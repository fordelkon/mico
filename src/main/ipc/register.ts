import { open, stat as statFile } from 'node:fs/promises'
import { IpcChannel } from '@shared/IpcChannel'
import {
  BrowserWindow,
  dialog,
  type IpcMain,
  type IpcMainInvokeEvent,
  ipcMain,
  shell
} from 'electron'
import type { McpServers } from '@main/ai/mcp'
import type { Models } from '@main/ai/models'
import type { SessionHost } from '@main/ai/session'
import type { Workspaces } from '@main/ai/workspace'
import {
  type CodeDocumentPickerDependencies,
  pickCodeDocuments
} from '@main/attachments/code-document-picker'
import type { AppearancePreferences } from '@main/desktop/appearance-preferences'
import type { DesktopActivity } from '@main/desktop/activity'
import type { MainWindow } from '@main/desktop/main-window'
import type { PreferencesStore } from '@main/desktop/preferences'
import type { TaskScheduler } from '@main/desktop/task-scheduler'
import type { SecretVault } from '@main/security/secret-vault'
import type { Memories } from '@main/ai/memory'
import type { SecretConsumer } from '@shared/ipc/schemas/secrets'
import { registerInvokeChannels } from './define-channel'
import { manageMemory } from './memory'
import { RendererSenderGate } from './renderer-sender-gate'
import { manageSecrets } from './secrets'
import type { SystemSettings } from './system-settings'

type IpcMainRegistrar = Pick<IpcMain, 'handle'>
type IpcDependencies = CodeDocumentPickerDependencies & {
  confirmMcpProgram: (window: BrowserWindow, command: string, args: string[]) => Promise<boolean>
  getWindow: typeof BrowserWindow.fromWebContents
  ipcMain: IpcMainRegistrar
  openPath: (fullPath: string) => Promise<string>
  pickDirectory: (window: BrowserWindow) => Promise<string | undefined>
}

interface IpcServices {
  activity: Pick<DesktopActivity, 'begin' | 'end' | 'observe' | 'sync'>
  preferences: Pick<PreferencesStore, 'get' | 'update'> &
    Partial<Pick<PreferencesStore, 'migrateLegacy' | 'patchDesktop'>>
  tasks?: Pick<TaskScheduler, 'manage'>
  secretVault?: Pick<SecretVault, 'manage'>
  systemSettings: Pick<SystemSettings, 'manage'>
  memories: Pick<Memories, 'manage'>
  mcp: Pick<McpServers, 'list' | 'save' | 'discover' | 'remove'> &
    Partial<Pick<McpServers, 'getSecretConsumers' | 'invalidateSecret'>>
  sessionHost: {
    agent: Pick<
      SessionHost['agent'],
      | 'abortAllTurns'
      | 'abortTurn'
      | 'startTurn'
      | 'steerTurn'
      | 'getCapabilities'
      | 'setSessionModelEntry'
      | 'setSessionThinkingEffort'
      | 'compact'
      | 'cancelCompaction'
    >
    sessions: Pick<
      SessionHost['sessions'],
      | 'createSession'
      | 'deleteSession'
      | 'listSessions'
      | 'loadSession'
      | 'listSteering'
      | 'getSessionDiagnostics'
      | 'updateFollowUps'
      | 'renameSession'
    > &
      Partial<Pick<SessionHost['sessions'], 'getSessionCacheDiagnostics'>>
    respondToPermission: SessionHost['respondToPermission']
  }
  mainWindow: Pick<MainWindow, 'isTrustedRendererUrl'>
  appearancePreferences: Pick<
    AppearancePreferences,
    'getThemeState' | 'setAppearancePreference' | 'setThemePreferences'
  >
  models: Pick<
    Models,
    'addModel' | 'discoverModels' | 'getLibrary' | 'saveLibrary' | 'syncModels' | 'testModel'
  > &
    Partial<Pick<Models, 'getSecretConsumers' | 'invalidateCache'>>
  workspace: Pick<
    Workspaces,
    | 'skillCatalog'
    | 'skillSettingsCatalog'
    | 'readSkillDocument'
    | 'addProject'
    | 'archiveProject'
    | 'getActiveProjectContext'
    | 'getDefaultWorkspaceContext'
    | 'listProjects'
    | 'renameProject'
    | 'setDefaultProject'
  >
}

function registerIpc(
  {
    activity,
    preferences,
    tasks,
    secretVault,
    systemSettings,
    memories,
    sessionHost,
    mainWindow,
    appearancePreferences,
    models,
    workspace,
    mcp
  }: IpcServices,
  dependencies: IpcDependencies = {
    getWindow: (webContents) => BrowserWindow.fromWebContents(webContents),
    ipcMain,
    confirmMcpProgram: async (window, command, args) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['Cancel', 'Run program'],
        defaultId: 0,
        cancelId: 0,
        message: 'Run this local MCP server to discover its tools?',
        detail: `This program runs outside a sandbox with your account's permissions. Only continue if you trust it.\n\nExecutable: ${command}\nArguments: ${JSON.stringify(args)}`
      })
      return response === 1
    },
    openPath: (fullPath) => shell.openPath(fullPath),
    pickDirectory: async (window) => {
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
      return result.canceled ? undefined : result.filePaths[0]
    },
    pickCodeDocuments: (window) =>
      dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] }),
    openFile: (filePath) => open(filePath, 'r'),
    stat: statFile
  }
): void {
  const getCallingWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      !mainWindow.isTrustedRendererUrl(event.senderFrame.url)
    ) {
      throw new Error('Untrusted IPC sender')
    }

    const window = dependencies.getWindow(event.sender)

    if (!window) {
      throw new Error('Window not found')
    }

    return window
  }

  const senderGate = new RendererSenderGate({
    abortAllTurns: (ownerId) => {
      activity.end(Number(ownerId))
      sessionHost.agent.abortAllTurns(ownerId)
    },
    cancelCompaction: (sessionId) => sessionHost.agent.cancelCompaction(sessionId)
  })

  const getSecretConsumers = (secretId: string): SecretConsumer[] => [
    ...(models.getSecretConsumers?.(secretId) ?? []),
    ...(mcp.getSecretConsumers?.(secretId) ?? [])
  ]
  const onSecretChanged = (secretId: string): void => {
    models.invalidateCache?.()
    mcp.invalidateSecret?.(secretId)
  }

  registerInvokeChannels(dependencies.ipcMain, getCallingWindow, {
    [IpcChannel.Preferences_Get]: () => preferences.get(),
    [IpcChannel.Preferences_Update]: async (patch) => {
      const saved = await preferences.update(patch)
      activity.sync()
      return saved
    },
    [IpcChannel.Preferences_MigrateLegacy]: async (payload) => {
      const saved = preferences.migrateLegacy
        ? await preferences.migrateLegacy(payload)
        : preferences.get()
      activity.sync()
      return saved
    },
    [IpcChannel.Tasks_Manage]: (request) => {
      if (!tasks) throw new Error('Scheduled tasks are unavailable.')
      return tasks.manage(request)
    },
    [IpcChannel.Secrets_Manage]: (request) =>
      secretVault
        ? secretVault.manage(request, { getConsumers: getSecretConsumers, onSecretChanged })
        : manageSecrets(request, undefined, { getConsumers: getSecretConsumers, onSecretChanged }),
    [IpcChannel.Memory_Manage]: (request) => manageMemory(memories, workspace, request),
    [IpcChannel.SystemSettings_Manage]: (request, { window }) =>
      systemSettings.manage(request, window),
    [IpcChannel.Mcp_List]: () => mcp.list(),
    [IpcChannel.Mcp_Discover]: async (server, { window }) => {
      if (
        server.transport === 'stdio' &&
        !(await dependencies.confirmMcpProgram(window, server.command, server.args))
      )
        return null
      return mcp.discover(server)
    },
    [IpcChannel.Mcp_Save]: (server) => mcp.save(server),
    [IpcChannel.Mcp_Remove]: (id) => mcp.remove(id),

    [IpcChannel.Skills_List]: async ({ projectId }) => {
      if (!projectId) return { skills: [], diagnostics: [] }
      return workspace.skillSettingsCatalog(projectId)
    },
    [IpcChannel.Skills_ReadDocument]: async ({ projectId, skillId }) =>
      workspace.readSkillDocument(projectId, skillId),

    [IpcChannel.WindowControls_Close]: (_input, { window }) => window.close(),
    [IpcChannel.WindowControls_IsFocused]: (_input, { window }) => window.isFocused(),
    [IpcChannel.WindowControls_IsFullscreen]: (_input, { window }) => window.isFullScreen(),
    [IpcChannel.WindowControls_IsMaximized]: (_input, { window }) => window.isMaximized(),
    [IpcChannel.WindowControls_Maximize]: (_input, { window }) => window.maximize(),
    [IpcChannel.WindowControls_Minimize]: (_input, { window }) => window.minimize(),
    [IpcChannel.WindowControls_ToggleFullscreen]: (_input, { window }) =>
      window.setFullScreen(!window.isFullScreen()),
    [IpcChannel.WindowControls_Unmaximize]: (_input, { window }) => window.unmaximize(),

    [IpcChannel.Appearance_SetPreference]: (input) =>
      appearancePreferences.setAppearancePreference(input),
    [IpcChannel.Appearance_GetThemeState]: () => appearancePreferences.getThemeState(),
    [IpcChannel.Appearance_SetThemePreferences]: (input) =>
      appearancePreferences.setThemePreferences(input),

    [IpcChannel.Attachments_PickCodeDocuments]: (_input, { window }) =>
      pickCodeDocuments(window, dependencies),

    [IpcChannel.Chat_StartTurn]: (request, { event, window }) => {
      const ownerId = String(event.sender.id)
      const { emitTurnEvent, emitTitleUpdate } = senderGate.connectTurn(event)
      const senderId = event.sender.id
      if (request.thinkingEffort && preferences.patchDesktop) {
        const nextEffort = request.thinkingEffort
        void preferences
          .patchDesktop((current) =>
            current.lastThinkingEffort === nextEffort
              ? current
              : { ...current, lastThinkingEffort: nextEffort }
          )
          .catch(() => undefined)
      }
      activity.begin(window, request.requestId)
      try {
        sessionHost.agent.startTurn(
          { ownerId, request },
          (item) => {
            emitTurnEvent(item)
            activity.observe(window, senderId, item)
          },
          emitTitleUpdate
        )
      } catch (error) {
        activity.end(senderId, request.requestId)
        throw error
      }
    },
    [IpcChannel.Chat_GetSkillCatalog]: async ({ projectId }) => {
      if (!projectId) return { skills: [], diagnostics: [] }
      return workspace.skillCatalog(projectId)
    },
    [IpcChannel.Chat_GetCapabilities]: (sessionId) => sessionHost.agent.getCapabilities(sessionId),
    [IpcChannel.Chat_RespondToPermission]: (response, { event }) =>
      sessionHost.respondToPermission(String(event.sender.id), response),
    [IpcChannel.Chat_SteerTurn]: (request, { event }) =>
      sessionHost.agent.steerTurn({ ownerId: String(event.sender.id), request }),
    [IpcChannel.Chat_ListSteering]: (sessionId) => sessionHost.sessions.listSteering(sessionId),
    [IpcChannel.Chat_AbortTurn]: (requestId, { event }) =>
      sessionHost.agent.abortTurn({ ownerId: String(event.sender.id), requestId }),

    [IpcChannel.Sessions_SetThinkingEffort]: ({ sessionId, thinkingEffort }) => {
      sessionHost.agent.setSessionThinkingEffort(sessionId, thinkingEffort)
      if (preferences.patchDesktop) {
        void preferences
          .patchDesktop((current) =>
            current.lastThinkingEffort === thinkingEffort
              ? current
              : { ...current, lastThinkingEffort: thinkingEffort }
          )
          .catch(() => undefined)
      }
    },
    [IpcChannel.Sessions_SetModelEntry]: ({ sessionId, modelEntryId }) =>
      sessionHost.agent.setSessionModelEntry(sessionId, modelEntryId),
    [IpcChannel.Sessions_Compact]: (request, { event }) =>
      senderGate.runCompaction(event, request, () => sessionHost.agent.compact(request.sessionId)),
    [IpcChannel.Sessions_CancelCompact]: (request, { event }) =>
      senderGate.cancelCompaction(event, request),
    [IpcChannel.Sessions_List]: () => sessionHost.sessions.listSessions(),
    [IpcChannel.Sessions_Create]: ({ title, projectId }) => {
      const context = projectId
        ? workspace.getActiveProjectContext(projectId)
        : workspace.getDefaultWorkspaceContext()

      return sessionHost.sessions.createSession({
        title,
        defaultProfile: null,
        projectId: context.projectId,
        cwd: context.rootPath
      })
    },
    [IpcChannel.Sessions_Delete]: (sessionId) => sessionHost.sessions.deleteSession(sessionId),
    [IpcChannel.Sessions_Load]: (sessionId) => sessionHost.sessions.loadSession(sessionId),
    [IpcChannel.Sessions_Diagnostics]: (id) => sessionHost.sessions.getSessionDiagnostics(id),
    [IpcChannel.Sessions_CacheDiagnostics]: (id) => {
      if (!sessionHost.sessions.getSessionCacheDiagnostics) {
        throw new Error('Session cache diagnostics are unavailable.')
      }
      return sessionHost.sessions.getSessionCacheDiagnostics(id)
    },
    [IpcChannel.Sessions_FollowUps]: (input) => sessionHost.sessions.updateFollowUps(input),
    [IpcChannel.Sessions_Rename]: ({ sessionId, title }) =>
      sessionHost.sessions.renameSession(sessionId, title),

    [IpcChannel.Workspaces_List]: () => workspace.listProjects(),
    [IpcChannel.Workspaces_AddFromDialog]: (_input, { window }) =>
      dependencies
        .pickDirectory(window)
        .then((directoryPath) => (directoryPath ? workspace.addProject(directoryPath) : undefined)),
    [IpcChannel.Workspaces_SetDefault]: (projectId) => workspace.setDefaultProject(projectId),
    [IpcChannel.Workspaces_Rename]: ({ projectId, name }) =>
      workspace.renameProject(projectId, name),
    [IpcChannel.Workspaces_Reveal]: async (projectId) => {
      const error = await dependencies.openPath(
        workspace.getActiveProjectContext(projectId).rootPath
      )
      if (error) throw new Error('Unable to open workspace folder')
    },
    [IpcChannel.Workspaces_Archive]: (projectId) => workspace.archiveProject(projectId),

    [IpcChannel.Providers_GetLibrary]: () => models.getLibrary(),
    [IpcChannel.Providers_SaveLibrary]: (library) => models.saveLibrary(library),
    [IpcChannel.Providers_DiscoverModels]: (configuration) => models.discoverModels(configuration),
    [IpcChannel.Providers_SyncModels]: (request) => models.syncModels(request),
    [IpcChannel.Providers_AddModel]: (request) => models.addModel(request),
    [IpcChannel.Providers_TestModel]: (request) => models.testModel(request)
  })
}

export { registerIpc }
