import { constants } from 'node:fs'
import { chmod, copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JsonDocument } from '@main/data/atomic-json'
import { discoverLocalToolchains, resolveActiveBashSandbox } from '@mico/coding-agent/sandbox'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import {
  DEFAULT_TIMEOUTS,
  type NetworkPreferences,
  NetworkSettingsSchema,
  type SystemSettingsRequest,
  type SystemSettingsResult,
  type UsagePeriod,
  type UsageRow
} from '@shared/ipc/schemas/system-settings'

import type { PathRegistry } from '../paths'

type SaveDialogFilter = {
  readonly name: string
  readonly extensions: string[]
}

type SaveDialogRequest = {
  readonly title: string
  readonly defaultPath: string
  readonly filters: SaveDialogFilter[]
}

type SaveDialogOutcome = {
  readonly canceled: boolean
  readonly filePath?: string
}

type SessionCacheAdapter = {
  readonly getCacheSize: () => Promise<number>
  readonly clearCache: () => Promise<void>
}

type SystemSettingsPaths = Pick<
  PathRegistry,
  | 'userDataDir'
  | 'networkFile'
  | 'sessionsDb'
  | 'providersDb'
  | 'catalogDb'
  | 'memoryDir'
  | 'memoryDb'
>

type SystemSettingsOptions<TWindow> = {
  paths: SystemSettingsPaths
  tempDir: string
  appVersion: string
  readUsage: (period: UsagePeriod) => UsageRow[]
  countSessions: () => number
  backupSessions: (destinationPath: string) => Promise<void>
  getSandboxSettings?: () => AgentSettings['sandbox']
  openPath: (fullPath: string) => Promise<string>
  showSaveDialog: (window: TWindow, options: SaveDialogRequest) => Promise<SaveDialogOutcome>
  sessionCache: SessionCacheAdapter
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 0
    throw error
  }
}

async function databaseSize(path: string): Promise<number> {
  const sizes = await Promise.all(['', '-wal', '-shm'].map((suffix) => fileSize(path + suffix)))
  return sizes.reduce((sum, size) => sum + size, 0)
}

async function memorySize(memoryDir: string, memoryDb: string): Promise<number> {
  const sqliteBytes = await databaseSize(memoryDb)
  let entries
  try {
    entries = await readdir(memoryDir, { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return sqliteBytes
    throw error
  }
  const legacySizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => fileSize(join(memoryDir, entry.name)))
  )
  return sqliteBytes + legacySizes.reduce((sum, size) => sum + size, 0)
}

class SystemSettings<TWindow> {
  private network?: JsonDocument<NetworkPreferences>

  constructor(private readonly options: SystemSettingsOptions<TWindow>) {}

  getNetworkSettings(): NetworkPreferences {
    return this.network?.value ?? DEFAULT_TIMEOUTS
  }

  async initialize(): Promise<void> {
    const path = this.options.paths.networkFile
    let settings = DEFAULT_TIMEOUTS
    try {
      settings = NetworkSettingsSchema.parse(JSON.parse(await readFile(path, 'utf8')))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        console.warn('Could not read network timeouts. Using the default timeouts.')
      }
    }
    this.network = new JsonDocument(path, settings)
  }

  async manage(request: SystemSettingsRequest, window: TWindow): Promise<SystemSettingsResult> {
    const { paths } = this.options
    switch (request.action) {
      case 'toolchains': {
        const settings = this.options.getSandboxSettings?.()
        const installations = await discoverLocalToolchains({
          mxcToolRoots: settings?.mxcToolRoots,
          macToolBins: settings?.macToolBins,
          deniedReadPaths: [paths.userDataDir, ...(settings?.deniedReadPaths ?? [])]
        })
        return { kind: 'toolchains', installations }
      }
      case 'network':
        return { kind: 'network', settings: this.network?.value ?? DEFAULT_TIMEOUTS }
      case 'save-network':
        if (!this.network)
          throw new Error('Network settings are unavailable. Restart Mico and try again.')
        return { kind: 'network', settings: await this.network.update(() => request.settings) }
      case 'about':
        return {
          kind: 'about',
          version: this.options.appVersion,
          platform: `${process.platform} · ${process.arch}`,
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          node: process.versions.node,
          bashSandbox: resolveActiveBashSandbox('auto')
        }
      case 'usage':
        return {
          kind: 'usage',
          rows: this.options.readUsage(request.period),
          period: request.period
        }
      case 'open-folder':
        return { kind: 'action', completed: !(await this.options.openPath(paths.userDataDir)) }
      case 'clear-cache':
        await this.options.sessionCache.clearCache()
        return { kind: 'action', completed: true }
      case 'storage': {
        const [sessionBytes, providerBytes, memoryBytes, catalogBytes, cacheBytes] =
          await Promise.all([
            databaseSize(paths.sessionsDb),
            databaseSize(paths.providersDb),
            memorySize(paths.memoryDir, paths.memoryDb),
            databaseSize(paths.catalogDb),
            this.options.sessionCache.getCacheSize()
          ])
        return {
          kind: 'storage',
          sessions: this.options.countSessions(),
          sessionBytes,
          providerBytes,
          memoryBytes,
          catalogBytes,
          cacheBytes
        }
      }
      case 'export-sessions':
      case 'export-usage': {
        const sessions = request.action === 'export-sessions'
        const extension = sessions ? 'sqlite' : 'json'
        const { canceled, filePath } = await this.options.showSaveDialog(window, {
          title: sessions ? 'Back up conversations and tool history' : 'Export usage report',
          defaultPath:
            'mico-' +
            (sessions ? 'sessions' : 'usage') +
            '-' +
            new Date().toISOString().slice(0, 10) +
            '.' +
            extension,
          filters: [{ name: sessions ? 'SQLite database' : 'JSON report', extensions: [extension] }]
        })
        if (canceled || !filePath) return { kind: 'action', completed: false }
        if (request.action === 'export-usage') {
          const report = {
            generatedAt: new Date().toISOString(),
            period: request.period,
            rows: this.options.readUsage(request.period)
          }
          await writeFile(filePath, JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 })
        } else {
          // A snapshot includes committed WAL pages, unlike copying the live database file.
          const temporary = await mkdtemp(join(this.options.tempDir, 'mico-sessions-'))
          const snapshot = join(temporary, 'sessions.sqlite')
          try {
            await this.options.backupSessions(snapshot)
            await chmod(snapshot, 0o600)
            await copyFile(snapshot, filePath, constants.COPYFILE_EXCL)
          } finally {
            await rm(temporary, { recursive: true, force: true })
          }
        }
        return { kind: 'action', completed: true }
      }
    }
  }
}

export { SystemSettings, type SystemSettingsOptions }
