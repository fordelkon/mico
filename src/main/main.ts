import { electronApp, optimizer } from '@electron-toolkit/utils'
import { IpcChannel } from '@shared/IpcChannel'
import type { EventChannel, IpcEventPayload } from '@shared/ipc/contracts'
import {
  app,
  BrowserWindow,
  dialog,
  nativeTheme,
  Notification,
  powerMonitor,
  safeStorage,
  session,
  shell
} from 'electron'
import { McpServers } from './ai/mcp'
import { Memories } from './ai/memory'
import { Models, networkProviders } from './ai/models'
import { readUsage, SessionHost } from './ai/session'
import { Workspaces } from './ai/workspace'
import { CatalogDatabase, CatalogStore } from './data/catalog'
import { SessionDatabase } from './data/sessions/database'
import { LifoDisposer, runStartupPhases } from './desktop/lifecycle'
import { createPathRegistry } from './desktop/paths'
import { AppearancePreferences } from './desktop/settings/appearance'
import { PreferencesStore } from './desktop/settings/preferences'
import { SystemSettings } from './desktop/settings/system-settings'
import { TaskScheduler } from './desktop/tasks/scheduler'
import { WorkspaceTerminalManager } from './desktop/terminal'
import { DesktopActivity } from './desktop/window/activity'
import { registerAppQuitHandler, registerProviderDraftFlush } from './desktop/window/closing'
import { MainWindow } from './desktop/window/main-window'
import { SystemTray } from './desktop/window/tray'
import { registerIpc } from './ipc/register'
import { sendIpcEvent } from './ipc/transport/event-emitter'
import { SecretVault } from './security/secret-vault'

type MainServices = {
  activity: DesktopActivity
  preferences: PreferencesStore
  systemSettings: SystemSettings<BrowserWindow>
  secretVault: SecretVault
  tasks: TaskScheduler
  memories: Memories
  mainWindow: MainWindow
  sessionHost: SessionHost
  mcp: McpServers
  appearancePreferences: AppearancePreferences
  models: Models
  tray: SystemTray
  terminal: WorkspaceTerminalManager
  workspace: Workspaces
  disposer: LifoDisposer
}

const WINDOW_STATE_CHANNEL = {
  fullscreen: IpcChannel.WindowControls_FullscreenChanged,
  maximized: IpcChannel.WindowControls_MaximizedChanged,
  focus: IpcChannel.WindowControls_FocusChanged
} as const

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
 * Create and initialize every main-process service in explicit dependency phases.
 * The provider draft flush listener registers before any window exists so a
 * renderer can never flush into an unregistered channel.
 */
async function createMainServices(): Promise<MainServices> {
  const paths = createPathRegistry(app.getPath('userData'))
  const getUserDataPath = (): string => paths.userDataDir
  const flushProviderDraft = registerProviderDraftFlush()
  const disposer = new LifoDisposer()

  let servicesRef: MainServices | undefined
  let preferences!: PreferencesStore

  const appearancePreferences = new AppearancePreferences({
    appearanceFile: paths.appearanceFile,
    nativeTheme,
    onThemeChanged: (state) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed()) continue
        sendIpcEvent(window.webContents, IpcChannel.Appearance_ThemeChanged, state)
      }
    }
  })
  const secretVault = new SecretVault({
    secretsFile: paths.secretsFile,
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: (value) => safeStorage.encryptString(value),
    decryptString: (buffer) => safeStorage.decryptString(buffer)
  })
  const sessionDatabase = new SessionDatabase({ getUserDataPath })
  const catalogDatabase = new CatalogDatabase({ getUserDataPath })
  const systemSettings = new SystemSettings<BrowserWindow>({
    paths,
    tempDir: app.getPath('temp'),
    appVersion: app.getVersion(),
    openPath: (fullPath) => shell.openPath(fullPath),
    showSaveDialog: (window, options) => dialog.showSaveDialog(window, options),
    sessionCache: {
      getCacheSize: () => session.defaultSession.getCacheSize(),
      clearCache: () => session.defaultSession.clearCache()
    },
    readUsage: (period) => readUsage(sessionDatabase, period),
    countSessions: () => servicesRef?.sessionHost.sessions.countSessions() ?? 0,
    backupSessions: async (destinationPath) => {
      await sessionDatabase.backup(destinationPath)
    },
    getSandboxSettings: () => preferences.get().agents.sandbox
  })
  const models = new Models({
    ...networkProviders(() => systemSettings.getNetworkSettings()),
    getUserDataPath,
    secretResolver: secretVault,
    secretCodec: secretVault
  })

  await runStartupPhases([
    {
      name: 'phase-1-core-storage',
      tasks: [
        { name: 'secretVault', run: () => secretVault.initialize() },
        {
          name: 'preferences',
          run: async () => {
            preferences = await PreferencesStore.open(paths.settingsFile)
          }
        },
        { name: 'systemSettings', run: () => systemSettings.initialize() },
        { name: 'appearancePreferences', run: () => appearancePreferences.initialize() },
        { name: 'sessionDatabase', run: () => sessionDatabase.initialize() },
        { name: 'catalogDatabase', run: () => catalogDatabase.initialize() }
      ]
    },
    {
      name: 'phase-2-models',
      tasks: [{ name: 'models', run: () => models.initialize() }]
    }
  ])

  const skillPreferences = () => preferences.get().skills
  const catalogStore = new CatalogStore(catalogDatabase)
  const workspace = new Workspaces({ getUserDataPath, skillPreferences, catalogStore })
  const mcp = new McpServers(paths.userDataDir, {
    catalogStore,
    secretResolver: secretVault,
    getCatalogTtlMs: () => preferences.get().agents.mcp.catalogTtlSeconds * 1_000,
    getDefaultTimeoutMs: () => preferences.get().agents.mcp.defaultTimeoutSeconds * 1_000
  })
  const memories = new Memories({ directory: paths.memoryDir })

  await runStartupPhases([
    {
      name: 'phase-3-ai-domains',
      tasks: [
        { name: 'workspace', run: () => workspace.initialize() },
        { name: 'mcp', run: () => mcp.initialize() },
        { name: 'memories', run: () => memories.initialize() }
      ]
    }
  ])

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
    userDataDir: paths.userDataDir,
    database: sessionDatabase,
    mcp,
    models,
    memories
  })
  sessionHost.sessions.recoverInterruptedRuns()
  sessionHost.goalRunner.recoverActiveGoals()
  sessionHost.durableApprovals.expireStale()
  void workspace
    .listProjects()
    .then((projects) =>
      Promise.allSettled(
        projects
          .filter((project) => project.available)
          .map((project) => sessionHost.worktrees.pruneStaleForWorkspace(project.rootPath))
      )
    )
    .catch(() => undefined)

  let tray: SystemTray
  const mainWindow = new MainWindow({
    shouldKeepWindowOpen: () =>
      preferences.get().desktop.closeToTray && tray.shouldKeepWindowOpen(),
    confirmClose: () => confirmQuitDialog(servicesRef),
    flushProviderDraft,
    getInitialBackgroundColor: () => appearancePreferences.getWindowBackgroundColor(),
    onWindowStateChange: (win, change) => {
      sendIpcEvent(win.webContents, WINDOW_STATE_CHANNEL[change.kind], change.value)
    }
  })
  tray = new SystemTray(mainWindow)

  const sendToMainWindow = <C extends EventChannel>(
    channel: C,
    payload: NoInfer<IpcEventPayload<C>>
  ): void => {
    const win = mainWindow.getWindow()
    if (win) sendIpcEvent(win.webContents, channel, payload)
  }

  preferences.onChange((snapshot) => {
    sendToMainWindow(IpcChannel.Preferences_Changed, snapshot)
  })

  const tasks = new TaskScheduler({
    tasksFile: paths.tasksFile,
    notify: (title, body) => {
      try {
        if (!Notification.isSupported()) return
        const notification = new Notification({ title: `Mico · ${title}`, body })
        notification.on('click', () => {
          mainWindow.show()
        })
        notification.show()
      } catch {
        // Ignore notification errors in headless runs.
      }
    },
    onSystemResume: (listener) => {
      powerMonitor.on('resume', listener)
      return () => {
        powerMonitor.off('resume', listener)
      }
    },
    onTriggered: (event) => {
      sendToMainWindow(IpcChannel.Tasks_Triggered, event)
    },
    onRunningChanged: (taskId) => {
      sendToMainWindow(IpcChannel.Tasks_RunningChanged, taskId)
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
  const activity = new DesktopActivity(() => preferences.get().desktop)
  const terminal = new WorkspaceTerminalManager()

  // Register disposers in initialization order so LIFO teardown closes upper
  // services (tasks, terminal, activity, agent) before underlying databases and tray.
  disposer.register('tray', () => tray.dispose())
  disposer.register('sessionDatabase', () => sessionDatabase.close())
  disposer.register('catalogDatabase', () => catalogDatabase.close())
  disposer.register('memories', () => memories.close())
  disposer.register('models', () => models.close())
  disposer.register('agent', () => sessionHost.dispose())
  disposer.register('activity', () => activity.dispose())
  disposer.register('terminal', () => terminal.dispose())
  disposer.register('tasks', () => tasks.dispose())

  const services: MainServices = {
    activity,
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
    tray,
    terminal,
    workspace,
    disposer
  }
  servicesRef = services
  return services
}

function startApp(services: MainServices): void {
  registerIpc({
    activity: services.activity,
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
    dispose: async () => {
      const summary = await services?.disposer.disposeAll()
      if (summary && (summary.timedOut.length > 0 || summary.failed.length > 0)) {
        console.error('Shutdown teardown summary reported issues', summary)
      }
    }
  })
} else {
  app.quit()
}
