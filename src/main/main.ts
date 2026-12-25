import { join } from 'node:path'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { IpcChannel } from '@shared/IpcChannel'
import { app, dialog } from 'electron'
import { McpServers } from './ai/mcp'
import { Memories } from './ai/memory'
import { Models } from './ai/models'
import { SessionHost } from './ai/session'
import { Workspaces } from './ai/workspace'
import { CatalogDatabase, CatalogStore } from './data/catalog'
import { SessionDatabase } from './data/sessions/database'
import { DesktopActivity } from './desktop/activity'
import { AppearancePreferences } from './desktop/appearance-preferences'
import { registerAppQuitHandler } from './desktop/lifecycle'
import { MainWindow } from './desktop/main-window'
import { PreferencesStore } from './desktop/preferences'
import { registerProviderDraftFlush } from './desktop/provider-draft-flush'
import { TaskScheduler } from './desktop/task-scheduler'
import { SystemTray } from './desktop/tray'
import { WorkspaceTerminalManager } from './desktop/workspace-terminal'
import { sendIpcEvent } from './ipc/define-channel'
import { registerIpc } from './ipc/register'
import { SystemSettings } from './ipc/system-settings'
import { SecretVault } from './security/secret-vault'

type MainServices = {
  preferences: PreferencesStore
  systemSettings: SystemSettings
  secretVault: SecretVault
  tasks: TaskScheduler
  memories: Memories
  mainWindow: MainWindow
  sessionHost: SessionHost
  mcp: McpServers
  appearancePreferences: AppearancePreferences
  models: Models
  catalogDatabase: CatalogDatabase
  sessionDatabase: SessionDatabase
  tray: SystemTray
  terminal: WorkspaceTerminalManager
  workspace: Workspaces
}

function confirmQuitDialog(services: MainServices | undefined): boolean {
  if (!services) return true
  const hasActive = services.sessionHost.agent.hasActiveTurns()
  const alwaysConfirm = services.preferences.get().desktop.confirmQuit
  if (!alwaysConfirm && !hasActive) return true
  return (
    dialog.showMessageBoxSync({
      type: 'question',
      message: 'Quit Mico?',
      detail: hasActive
        ? 'An active agent reply or summary is still running and will stop.'
        : 'Are you sure you want to quit Mico?',
      buttons: ['Cancel', 'Quit'],
      defaultId: 0,
      cancelId: 0
    }) === 1
  )
}

/**
 * Create and initialize every main-process service in dependency order. The
 * provider draft flush listener registers here, before any window exists, so
 * a renderer can never flush into an unregistered channel.
 */
async function createMainServices(): Promise<MainServices> {
  const userDataDir = app.getPath('userData')
  const flushProviderDraft = registerProviderDraftFlush()
  const appearancePreferences = new AppearancePreferences()
  const secretVault = new SecretVault()
  await secretVault.initialize()
  const preferences = await PreferencesStore.open(userDataDir)
  const sessionDatabase = new SessionDatabase()
  const catalogDatabase = new CatalogDatabase({ getUserDataPath: () => userDataDir })
  const systemSettings = new SystemSettings(sessionDatabase)
  await systemSettings.initialize()
  const models = new Models({
    ...systemSettings.providerDependencies,
    secretResolver: secretVault,
    secretCodec: secretVault
  })
  const skillPreferences = () => preferences.get().skills

  await appearancePreferences.initialize()
  await models.initialize()
  await sessionDatabase.initialize()
  await catalogDatabase.initialize()

  const catalogStore = new CatalogStore(catalogDatabase)
  const workspace = new Workspaces({ skillPreferences, catalogStore })
  const mcp = new McpServers(userDataDir, {
    catalogStore,
    secretResolver: secretVault,
    getCatalogTtlMs: () => preferences.get().agents.mcp.catalogTtlSeconds * 1_000,
    getDefaultTimeoutMs: () => preferences.get().agents.mcp.defaultTimeoutSeconds * 1_000
  })
  await workspace.initialize()
  await mcp.initialize()

  const memories = new Memories({ directory: join(userDataDir, 'memory') })
  await memories.initialize()
  const sessionHost = new SessionHost({
    getAutoCompactionPercent: () => {
      const { autoCompaction } = preferences.get().desktop
      if (autoCompaction === 'default') return undefined
      return autoCompaction === 'off' ? false : Number(autoCompaction)
    },
    resolveCompactionModel: () => {
      const { compactionModel } = preferences.get().desktop
      return compactionModel ? models.resolveBackgroundModel(compactionModel) : undefined
    },
    getTitleOptions: () => {
      const { generateTitles, titleInstructions, titleModel, titleThinking } =
        preferences.get().desktop
      return {
        enabled: generateTitles,
        instructions: titleInstructions,
        thinkingEffort: titleThinking,
        resolveProvider: titleModel
          ? () => models.resolveBackgroundModel(titleModel).provider
          : undefined
      }
    },
    skillPreferences,
    desktopSettings: () => preferences.get().desktop,
    agentSettings: () => preferences.get().agents,
    workspaceSettings: () => preferences.get().workspace,
    networkSettings: () => systemSettings.getNetworkSettings(),
    userDataDir,
    resolveBackgroundModel: (entryId) => models.resolveBackgroundModel(entryId),
    database: sessionDatabase,
    mcp,
    models,
    memories
  })
  sessionHost.sessions.recoverInterruptedRuns()
  sessionHost.goalRunner.recoverActiveGoals()
  sessionHost.durableApprovals.expireStale()

  // The tray is constructed after the window it monitors; the closure defers the
  // reference so the quit behavior reads the final tray instance.
  let tray: SystemTray
  let servicesRef: MainServices | undefined
  const mainWindow = new MainWindow({
    shouldKeepWindowOpen: () =>
      preferences.get().desktop.closeToTray && tray.shouldKeepWindowOpen(),
    confirmClose: () => confirmQuitDialog(servicesRef),
    flushProviderDraft,
    getInitialBackgroundColor: () => appearancePreferences.getWindowBackgroundColor()
  })
  tray = new SystemTray(mainWindow)

  preferences.onChange((snapshot) => {
    const win = mainWindow.getWindow()
    if (win) sendIpcEvent(win.webContents, IpcChannel.Preferences_Changed, snapshot)
  })

  const tasks = new TaskScheduler({
    userDataDir,
    focusWindow: () => mainWindow.show(),
    onTriggered: (event) => {
      const win = mainWindow.getWindow()
      if (win) sendIpcEvent(win.webContents, IpcChannel.Tasks_Triggered, event)
    },
    runReadonlyTask: async (task, effectivePrompt) => {
      const context = task.projectId
        ? workspace.getActiveProjectContext(task.projectId)
        : workspace.getDefaultWorkspaceContext()
      return sessionHost.runScheduledReadonlyTurn({
        projectId: context.projectId,
        cwd: context.rootPath,
        title: task.title,
        prompt: effectivePrompt
      })
    }
  })
  await tasks.initialize()

  mainWindow.initialize()
  tray.initialize()
  const terminal = new WorkspaceTerminalManager()

  const services: MainServices = {
    preferences,
    systemSettings,
    secretVault,
    tasks,
    memories,
    mainWindow,
    sessionHost,
    mcp,
    appearancePreferences,
    models,
    catalogDatabase,
    sessionDatabase,
    tray,
    terminal,
    workspace
  }
  servicesRef = services
  return services
}

function startApp(services: MainServices): void {
  registerIpc({
    activity: new DesktopActivity(() => services.preferences.get().desktop),
    preferences: services.preferences,
    tasks: services.tasks,
    terminal: services.terminal,
    secretVault: services.secretVault,
    systemSettings: services.systemSettings,
    memories: services.memories,
    mcp: services.mcp,
    sessionHost: services.sessionHost,
    mainWindow: services.mainWindow,
    appearancePreferences: services.appearancePreferences,
    models: services.models,
    workspace: services.workspace
  })

  app.on('activate', () => {
    services.mainWindow.show()
  })
}

function watchDiagnostics(): void {
  app.on('child-process-gone', (_, details) => {
    console.error('[chat-renderer-debug] child-process-gone', details)
  })

  app.on('render-process-gone', (_, webContents, details) => {
    console.error('[chat-renderer-debug] render-process-gone', {
      details,
      webContentsId: webContents.id,
      url: webContents.getURL()
    })
  })

  app.on('web-contents-created', (_, webContents) => {
    webContents.on('console-message', ({ level, lineNumber, message, sourceId }) => {
      if (level !== 'error') return

      console.error('[chat-renderer-debug] renderer-console-error', {
        lineNumber,
        message,
        sourceId
      })
    })
    webContents.on('unresponsive', () => {
      console.error('[chat-renderer-debug] renderer-unresponsive', {
        webContentsId: webContents.id
      })
    })
  })
}

// E2E and manual test runs redirect all persistence to an isolated directory.
// The single-instance lock is scoped to userData, so this also lets a test
// instance run beside the installed application.
const testUserDataDir = process.env['MICO_USER_DATA_DIR']
if (testUserDataDir) app.setPath('userData', testUserDataDir)

const gotTheLock = app.requestSingleInstanceLock()

if (gotTheLock) {
  watchDiagnostics()

  let services: MainServices | undefined
  const startup = app.whenReady().then(async () => {
    electronApp.setAppUserModelId('com.electron')

    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    services = await createMainServices()
    startApp(services)
  })

  void startup.catch((error) => {
    const message = error instanceof Error ? error.message : 'Unknown startup error.'
    const migration =
      /^(Session|Catalog|Provider|Memory) database contains unknown migration ([\w-]+)\.$/.exec(
        message
      )
    const detail = migration
      ? `The ${migration[1].toLowerCase()} database uses an incompatible format (${migration[2]}). Back up the data folder and open it with a compatible Mico version. For development, set MICO_USER_DATA_DIR to an empty folder.\n\n${app.getPath('userData')}`
      : 'Mico could not initialize its desktop services. Check the application logs and restart.'
    dialog.showErrorBox('Mico could not start', detail)
    app.exit(1)
  })

  app.on('second-instance', () => {
    void startup.then(
      () => services?.mainWindow.show(),
      () => undefined
    )
  })

  registerAppQuitHandler({
    app,
    confirm: () => confirmQuitDialog(services),
    prepareToQuit: async () => {
      await startup
      try {
        services?.tasks.dispose()
      } finally {
        services?.terminal.dispose()
      }
      services?.tray.beginQuit()
      services?.sessionHost.agent.beginShutdown()
      const mcpClose = services?.mcp.close()
      try {
        await services?.mainWindow.prepareToQuit()
      } finally {
        try {
          await services?.sessionHost.agent.drain()
        } finally {
          await mcpClose
        }
      }
    },
    dispose: () => {
      try {
        services?.tasks.dispose()
      } finally {
        try {
          services?.terminal.dispose()
        } finally {
          try {
            services?.sessionHost.agent.dispose()
          } finally {
            try {
              services?.models.close()
            } finally {
              try {
                services?.memories.close()
              } finally {
                try {
                  services?.catalogDatabase.close()
                } finally {
                  try {
                    services?.sessionDatabase.close()
                  } finally {
                    services?.tray.dispose()
                  }
                }
              }
            }
          }
        }
      }
    }
  })
} else {
  app.quit()
}
