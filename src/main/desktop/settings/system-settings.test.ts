import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SandboxSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import {
  DEFAULT_TIMEOUTS,
  type UsagePeriod,
  type UsageRow
} from '@shared/ipc/schemas/system-settings'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createPathRegistry } from '../paths'
import { SystemSettings, type SystemSettingsOptions } from './system-settings'

type FakeWindow = { readonly id: string }

describe('SystemSettings', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function createFixture(
    options: Partial<SystemSettingsOptions<FakeWindow>> = {},
    cacheSize = 4096
  ) {
    const userDataDir = await mkdtemp(join(tmpdir(), 'mico-system-settings-'))
    const tempDir = await mkdtemp(join(tmpdir(), 'mico-system-settings-tmp-'))
    tempDirs.push(userDataDir, tempDir)
    const paths = createPathRegistry(userDataDir)

    const readUsage = vi.fn<(period: UsagePeriod) => UsageRow[]>(() => [])
    const countSessions = vi.fn<() => number>(() => 0)
    const backupSessions = vi.fn<(destinationPath: string) => Promise<void>>(
      async (destinationPath) => {
        await writeFile(destinationPath, 'sqlite-snapshot-bytes', 'utf8')
      }
    )
    const openPath = vi.fn<(fullPath: string) => Promise<string>>().mockResolvedValue('')
    const showSaveDialog = vi
      .fn<SystemSettingsOptions<FakeWindow>['showSaveDialog']>()
      .mockResolvedValue({ canceled: true, filePath: '' })
    const clearCache = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const getCacheSize = vi.fn<() => Promise<number>>().mockResolvedValue(cacheSize)

    const baseOptions: SystemSettingsOptions<FakeWindow> = {
      paths,
      tempDir,
      appVersion: '1.2.3-test',
      readUsage,
      countSessions,
      backupSessions,
      openPath,
      showSaveDialog,
      sessionCache: { getCacheSize, clearCache },
      ...options
    }

    const window: FakeWindow = { id: 'win-1' }
    const settings = new SystemSettings(baseOptions)
    await settings.initialize()

    return {
      backupSessions,
      baseOptions,
      clearCache,
      countSessions,
      getCacheSize,
      openPath,
      paths,
      readUsage,
      settings,
      showSaveDialog,
      tempDir,
      userDataDir,
      window
    }
  }

  it.runIf(process.platform === 'win32')(
    'user scans tools when a custom path is blocked, then the inventory honors the current settings',
    async () => {
      const folder = await mkdtemp(join(tmpdir(), 'mico-scan-'))
      tempDirs.push(folder)
      await writeFile(join(folder, 'python.exe'), 'discovery does not execute this file')
      const sandbox = SandboxSettingsSchema.parse({ mxcToolRoots: [folder] })
      const { settings, window } = await createFixture({ getSandboxSettings: () => sandbox })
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
    const { paths, settings, window } = await createFixture({ countSessions }, 8192)

    await writeFile(paths.sessionsDb, '123456', 'utf8')
    await writeFile(paths.providersDb, '12345678', 'utf8')
    await writeFile(paths.catalogDb, '1234', 'utf8')
    await mkdir(paths.memoryDir, { recursive: true })
    await writeFile(paths.memoryDb, '123', 'utf8')
    await writeFile(join(paths.memoryDir, 'legacy.json'), '{}', 'utf8')

    const result = await settings.manage({ action: 'storage' }, window)

    expect(countSessions).toHaveBeenCalledOnce()
    expect(result).toMatchObject({
      kind: 'storage',
      sessions: 17,
      sessionBytes: 6,
      providerBytes: 8,
      catalogBytes: 4,
      memoryBytes: 5,
      cacheBytes: 8192
    })
  })

  it('user queries usage metrics when managing system settings, then injected readUsage supplies rows for the period', async () => {
    const sampleRows: UsageRow[] = [
      {
        model: 'claude-sonnet',
        workspace: 'mico',
        runs: 2,
        failed: 0,
        calls: 5,
        checkpoints: 1,
        steps: 4,
        reportedSteps: 4,
        tokens: 1200,
        input: 900,
        output: 300,
        cacheRead: 0,
        cacheWrite: 0
      }
    ]
    const readUsage = vi.fn<(period: UsagePeriod) => UsageRow[]>(() => sampleRows)
    const { settings, window } = await createFixture({ readUsage })

    await expect(settings.manage({ action: 'usage', period: '7' }, window)).resolves.toEqual({
      kind: 'usage',
      period: '7',
      rows: sampleRows
    })
    expect(readUsage).toHaveBeenCalledWith('7')
  })

  it('user updates network timeouts when saving settings, then values persist across restarts', async () => {
    const { baseOptions, settings, window } = await createFixture()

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

    const reloaded = new SystemSettings(baseOptions)
    await reloaded.initialize()
    expect(reloaded.getNetworkSettings()).toEqual(nextSettings)
  })

  it('user views about info, opens data folder, and clears cache when managing desktop settings, then actions complete', async () => {
    const { clearCache, openPath, settings, userDataDir, window } = await createFixture()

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
    const { backupSessions, readUsage, settings, showSaveDialog, tempDir, window } =
      await createFixture()

    // Cancelled save dialog returns completed: false without writing files.
    await expect(settings.manage({ action: 'export-usage', period: '7' }, window)).resolves.toEqual(
      { kind: 'action', completed: false }
    )
    expect(showSaveDialog).toHaveBeenCalledWith(
      window,
      expect.objectContaining({ title: 'Export usage report' })
    )

    const usagePath = join(tempDir, 'usage-report.json')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: usagePath })
    await expect(
      settings.manage({ action: 'export-usage', period: '30' }, window)
    ).resolves.toEqual({ kind: 'action', completed: true })
    expect(readUsage).toHaveBeenCalledWith('30')
    const writtenUsage = JSON.parse(await readFile(usagePath, 'utf8'))
    expect(writtenUsage).toMatchObject({ period: '30', rows: [] })

    const backupPath = join(tempDir, 'sessions-backup.sqlite')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: backupPath })
    await expect(settings.manage({ action: 'export-sessions' }, window)).resolves.toEqual({
      kind: 'action',
      completed: true
    })
    expect(backupSessions).toHaveBeenCalledOnce()
    expect((await stat(backupPath)).size).toBeGreaterThan(0)
  })
})
