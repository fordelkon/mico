import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionDatabase } from '@main/data/sessions/database'
import { SandboxSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import { DEFAULT_TIMEOUTS } from '@shared/ipc/schemas/system-settings'
import type { BrowserWindow, SaveDialogOptions, SaveDialogReturnValue } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SystemSettings, type SystemSettingsOptions } from './system-settings'

function createFakeWindow(cacheSize = 4096) {
  const clearCache = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const getCacheSize = vi.fn<() => Promise<number>>().mockResolvedValue(cacheSize)
  // SAFETY: SystemSettings only interacts with window.webContents.session cache methods and passes window to save dialogs.
  const window = Object.assign(Object.create(null) as BrowserWindow, {
    webContents: {
      session: { clearCache, getCacheSize }
    }
  })
  return { clearCache, getCacheSize, window }
}

describe('SystemSettings', () => {
  const tempDirs: string[] = []
  const databases: SessionDatabase[] = []

  afterEach(async () => {
    for (const db of databases.splice(0)) {
      db.close()
    }
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function createFixture(options: Partial<SystemSettingsOptions> = {}) {
    const userDataDir = await mkdtemp(join(tmpdir(), 'mico-system-settings-'))
    const tempDir = await mkdtemp(join(tmpdir(), 'mico-system-settings-tmp-'))
    tempDirs.push(userDataDir, tempDir)

    const database = new SessionDatabase({ getUserDataPath: () => userDataDir })
    await database.initialize()
    databases.push(database)

    const openPath = vi.fn<(fullPath: string) => Promise<string>>().mockResolvedValue('')
    const showSaveDialog = vi
      .fn<(window: BrowserWindow, options: SaveDialogOptions) => Promise<SaveDialogReturnValue>>()
      .mockResolvedValue({ canceled: true, filePath: '' })

    const settings = new SystemSettings(database, {
      getUserDataDir: () => userDataDir,
      getTempDir: () => tempDir,
      getAppVersion: () => '1.2.3-test',
      openPath,
      showSaveDialog,
      ...options
    })
    await settings.initialize()

    return { database, openPath, settings, showSaveDialog, tempDir, userDataDir }
  }

  it.runIf(process.platform === 'win32')(
    'user scans tools when a custom path is blocked, then the inventory honors the current settings',
    async () => {
      const folder = await mkdtemp(join(tmpdir(), 'mico-scan-'))
      tempDirs.push(folder)
      await writeFile(join(folder, 'python.exe'), 'discovery does not execute this file')
      const sandbox = SandboxSettingsSchema.parse({ mxcToolRoots: [folder] })
      const { settings } = await createFixture({ getSandboxSettings: () => sandbox })
      const { window } = createFakeWindow()
      const scan = () => settings.manage({ action: 'toolchains' }, window)
      const match = { name: 'python', root: folder, bin: folder }
      expect(await scan()).toMatchObject({
        kind: 'toolchains',
        installations: expect.arrayContaining([match])
      })
      sandbox.deniedReadPaths.push(folder)
      expect(await scan()).toMatchObject({ installations: expect.not.arrayContaining([match]) })
    }
  )

  it('user inspects storage metrics when countSessions is injected, then the injected counter supplies session totals alongside disk sizes', async () => {
    const countSessions = vi.fn<() => number>(() => 17)
    const { settings, userDataDir } = await createFixture({ countSessions })
    const { window } = createFakeWindow(8192)

    await writeFile(join(userDataDir, 'providers.db'), '12345678', 'utf8')
    await writeFile(join(userDataDir, 'catalog.db'), '1234', 'utf8')
    await mkdir(join(userDataDir, 'memory'), { recursive: true })
    await writeFile(join(userDataDir, 'memory', 'legacy.json'), '{}', 'utf8')

    const result = await settings.manage({ action: 'storage' }, window)

    expect(countSessions).toHaveBeenCalledOnce()
    expect(result).toMatchObject({
      kind: 'storage',
      sessions: 17,
      providerBytes: 8,
      catalogBytes: 4,
      memoryBytes: 2,
      cacheBytes: 8192
    })
    expect(result.kind === 'storage' && result.sessionBytes > 0).toBe(true)
  })

  it('user inspects storage metrics when countSessions is omitted, then session count falls back to the database', async () => {
    const { database, settings } = await createFixture()
    const { window } = createFakeWindow(0)

    database.connection
      .prepare(
        'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('session-1', 'Test', 1, 1, 1)

    const result = await settings.manage({ action: 'storage' }, window)

    expect(result).toMatchObject({ kind: 'storage', sessions: 1 })
  })

  it('user updates network timeouts when saving settings, then values persist across restarts', async () => {
    const { database, settings, userDataDir } = await createFixture()
    const { window } = createFakeWindow()

    expect(await settings.manage({ action: 'network' }, window)).toEqual({
      kind: 'network',
      settings: DEFAULT_TIMEOUTS
    })

    const nextSettings = {
      ...DEFAULT_TIMEOUTS,
      firstResponse: 15,
      idle: 30
    }
    await expect(
      settings.manage({ action: 'save-network', settings: nextSettings }, window)
    ).resolves.toEqual({ kind: 'network', settings: nextSettings })

    const reloaded = new SystemSettings(database, { getUserDataDir: () => userDataDir })
    await reloaded.initialize()
    expect(reloaded.getNetworkSettings()).toEqual(nextSettings)
  })

  it('user views about info, opens data folder, and clears cache when managing desktop settings, then actions complete', async () => {
    const { openPath, settings, userDataDir } = await createFixture()
    const { clearCache, window } = createFakeWindow()

    const about = await settings.manage({ action: 'about' }, window)
    expect(about).toMatchObject({
      kind: 'about',
      version: '1.2.3-test',
      node: process.versions.node
    })

    await expect(settings.manage({ action: 'open-folder' }, window)).resolves.toEqual({
      kind: 'action',
      completed: true
    })
    expect(openPath).toHaveBeenCalledWith(userDataDir)

    await expect(settings.manage({ action: 'clear-cache' }, window)).resolves.toEqual({
      kind: 'action',
      completed: true
    })
    expect(clearCache).toHaveBeenCalledOnce()
  })

  it('user exports usage reports and session backups when save dialog confirms or cancels, then files write cleanly', async () => {
    const { settings, showSaveDialog, tempDir } = await createFixture()
    const { window } = createFakeWindow()

    // Cancelled save dialog returns completed: false without writing files.
    await expect(settings.manage({ action: 'export-usage', period: '7' }, window)).resolves.toEqual(
      { kind: 'action', completed: false }
    )

    const usagePath = join(tempDir, 'usage-report.json')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: usagePath })
    await expect(
      settings.manage({ action: 'export-usage', period: '30' }, window)
    ).resolves.toEqual({ kind: 'action', completed: true })
    const writtenUsage = JSON.parse(await readFile(usagePath, 'utf8'))
    expect(writtenUsage).toMatchObject({ period: '30', rows: [] })

    const backupPath = join(tempDir, 'sessions-backup.sqlite')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: backupPath })
    await expect(settings.manage({ action: 'export-sessions' }, window)).resolves.toEqual({
      kind: 'action',
      completed: true
    })
    expect((await stat(backupPath)).size).toBeGreaterThan(0)
  })
})
