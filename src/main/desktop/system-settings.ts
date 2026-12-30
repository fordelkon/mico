import { constants } from 'node:fs'
import { chmod, copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { networkProviders } from '@main/ai/models'
import { readUsage } from '@main/ai/session'
import { JsonDocument } from '@main/data/atomic-json'
import type { SessionDatabase } from '@main/data/sessions/database'
import { discoverLocalToolchains, resolveActiveBashSandbox } from '@mico/coding-agent/sandbox'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import {
  DEFAULT_TIMEOUTS,
  type NetworkPreferences,
  NetworkSettingsSchema,
  type SystemSettingsRequest,
  type SystemSettingsResult
} from '@shared/ipc/schemas/system-settings'
import {
  app,
  type BrowserWindow,
  dialog,
  type SaveDialogOptions,
  type SaveDialogReturnValue,
  shell
} from 'electron'

type SystemSettingsOptions = {
  getSandboxSettings?: () => AgentSettings['sandbox']
  countSessions?: () => number
  getUserDataDir?: () => string
  getTempDir?: () => string
  getAppVersion?: () => string
  openPath?: (fullPath: string) => Promise<string>
  showSaveDialog?: (
    window: BrowserWindow,
    options: SaveDialogOptions
  ) => Promise<SaveDialogReturnValue>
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

async function memorySize(directory: string): Promise<number> {
  const sqliteBytes = await databaseSize(join(directory, 'memory.db'))
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return sqliteBytes
    throw error
  }
  const legacySizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => fileSize(join(directory, entry.name)))
  )
  return sqliteBytes + legacySizes.reduce((sum, size) => sum + size, 0)
}

class SystemSettings {
  private network?: JsonDocument<NetworkPreferences>
  readonly providerDependencies = networkProviders(() => this.network?.value ?? DEFAULT_TIMEOUTS)

  constructor(
    private readonly database: SessionDatabase,
    private readonly options: SystemSettingsOptions = {}
  ) {}

  getNetworkSettings(): NetworkPreferences {
    return this.network?.value ?? DEFAULT_TIMEOUTS
  }

  async initialize(): Promise<void> {
    const path = join(this.userDataDir(), 'network.json')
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

  async manage(
    request: SystemSettingsRequest,
    window: BrowserWindow
  ): Promise<SystemSettingsResult> {
    const directory = this.userDataDir()
    switch (request.action) {
      case 'toolchains': {
        const settings = this.options.getSandboxSettings?.()
        const installations = await discoverLocalToolchains({
          mxcToolRoots: settings?.mxcToolRoots,
          macToolBins: settings?.macToolBins,
          deniedReadPaths: [directory, ...(settings?.deniedReadPaths ?? [])]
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
          version: this.appVersion(),
          platform: `${process.platform} · ${process.arch}`,
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          node: process.versions.node,
          bashSandbox: resolveActiveBashSandbox('auto')
        }
      case 'usage':
        return {
          kind: 'usage',
          rows: readUsage(this.database, request.period),
          period: request.period
        }
      case 'open-folder':
        return { kind: 'action', completed: !(await this.openPath(directory)) }
      case 'clear-cache':
        await window.webContents.session.clearCache()
        return { kind: 'action', completed: true }
      case 'storage': {
        const [sessionBytes, providerBytes, memoryBytes, catalogBytes, cacheBytes] =
          await Promise.all([
            databaseSize(join(directory, 'sessions.db')),
            databaseSize(join(directory, 'providers.db')),
            memorySize(join(directory, 'memory')),
            databaseSize(join(directory, 'catalog.db')),
            window.webContents.session.getCacheSize()
          ])
        return {
          kind: 'storage',
          sessions: this.countSessions(),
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
        const { canceled, filePath } = await this.showSaveDialog(window, {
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
            rows: readUsage(this.database, request.period)
          }
          await writeFile(filePath, JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 })
        } else {
          // A snapshot includes committed WAL pages, unlike copying the live database file.
          const temporary = await mkdtemp(join(this.tempDir(), 'mico-sessions-'))
          const snapshot = join(temporary, 'sessions.sqlite')
          try {
            await this.database.connection.backup(snapshot)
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

  private countSessions(): number {
    if (this.options.countSessions) {
      return this.options.countSessions()
    }
    const row = this.database.connection
      .prepare<[], { sessions: number }>('SELECT count(*) AS sessions FROM sessions')
      .get()
    return row?.sessions ?? 0
  }

  private userDataDir(): string {
    return this.options.getUserDataDir ? this.options.getUserDataDir() : app.getPath('userData')
  }

  private tempDir(): string {
    return this.options.getTempDir ? this.options.getTempDir() : app.getPath('temp')
  }

  private appVersion(): string {
    return this.options.getAppVersion ? this.options.getAppVersion() : app.getVersion()
  }

  private openPath(fullPath: string): Promise<string> {
    return this.options.openPath ? this.options.openPath(fullPath) : shell.openPath(fullPath)
  }

  private showSaveDialog(
    window: BrowserWindow,
    options: SaveDialogOptions
  ): Promise<SaveDialogReturnValue> {
    return this.options.showSaveDialog
      ? this.options.showSaveDialog(window, options)
      : dialog.showSaveDialog(window, options)
  }
}

export { SystemSettings, type SystemSettingsOptions }
