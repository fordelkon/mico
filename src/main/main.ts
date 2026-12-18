import { join } from 'node:path'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { app } from 'electron'
import { McpServers } from './ai/mcp'
import { Memories } from './ai/memory'
import { Models } from './ai/models'
import { SessionHost } from './ai/session'
import { Workspaces } from './ai/workspace'
import { SessionDatabase } from './data/sessions/database'
import { AppearancePreferences } from './desktop/appearance-preferences'
import { registerAppQuitHandler } from './desktop/lifecycle'
import { MainWindow } from './desktop/main-window'
import { registerProviderDraftFlush } from './desktop/provider-draft-flush'
import { SystemTray } from './desktop/tray'
import { registerIpc } from './ipc/register'

type MainServices = {
  mainWindow: MainWindow
  sessionHost: SessionHost
  appearancePreferences: AppearancePreferences
  models: Models
  mcp: McpServers
  sessionDatabase: SessionDatabase
  tray: SystemTray
  workspace: Workspaces
}

/**
 * Create and initialize every main-process service in dependency order. The
 * provider draft flush listener registers here, before any window exists, so
 * a renderer can never flush into an unregistered channel.
 */
async function createMainServices(): Promise<MainServices> {
  const flushProviderDraft = registerProviderDraftFlush()
  const appearancePreferences = new AppearancePreferences()
  const models = new Models()
  const sessionDatabase = new SessionDatabase()
  const workspace = new Workspaces()
  const mcp = new McpServers(app.getPath('userData'))

  await appearancePreferences.initialize()
  await models.initialize()
  await sessionDatabase.initialize()
  await workspace.initialize()
  await mcp.initialize()

  const memories = new Memories({ directory: join(app.getPath('userData'), 'memory') })
  const sessionHost = new SessionHost({
    database: sessionDatabase,
    mcp,
    models,
    memories
  })
  sessionHost.sessions.recoverInterruptedRuns()

  // The tray is constructed after the window it monitors; the closure defers the
  // reference so the quit behavior reads the final tray instance.
  let tray: SystemTray
  const mainWindow = new MainWindow({
    shouldKeepWindowOpen: () => tray.shouldKeepWindowOpen(),
    flushProviderDraft,
    getInitialBackgroundColor: () => appearancePreferences.getWindowBackgroundColor()
  })
  tray = new SystemTray(mainWindow)

  mainWindow.initialize()
  tray.initialize()

  return {
    mainWindow,
    sessionHost,
    mcp,
    appearancePreferences,
    models,
    sessionDatabase,
    tray,
    workspace
  }
}

function startApp(services: MainServices): void {
  registerIpc({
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

  app.on('second-instance', () => {
    void startup.then(() => services?.mainWindow.show())
  })

  registerAppQuitHandler({
    app,
    prepareToQuit: async () => {
      await startup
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
        services?.sessionHost.agent.dispose()
      } finally {
        try {
          services?.models.close()
        } finally {
          try {
            services?.sessionDatabase.close()
          } finally {
            services?.tray.dispose()
          }
        }
      }
    }
  })
} else {
  app.quit()
}
