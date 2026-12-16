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
import type { Conversations } from './ai/conversation'
import type { McpServers } from './ai/mcp'
import type { Models } from './ai/models'
import type { Workspaces } from './ai/workspace'
import {
  type CodeDocumentPickerDependencies,
  pickCodeDocuments
} from './attachments/code-document-picker'
import { registerInvokeChannels } from './ipc/define-channel'
import { RendererSenderGate } from './ipc/renderer-sender-gate'
import type { MainWindowService } from './services/main-window-service'
import type { PreferenceService } from './services/preference-service'

type IpcMainRegistrar = Pick<IpcMain, 'handle'>
type IpcDependencies = CodeDocumentPickerDependencies & {
  confirmMcpProgram: (window: BrowserWindow, command: string, args: string[]) => Promise<boolean>
  getWindow: typeof BrowserWindow.fromWebContents
  ipcMain: IpcMainRegistrar
  openPath: (fullPath: string) => Promise<string>
  pickDirectory: (window: BrowserWindow) => Promise<string | undefined>
}

interface IpcServices {
  mcp: Pick<McpServers, 'list' | 'save' | 'discover' | 'remove'>
  conversations: {
    agent: Pick<
      Conversations['agent'],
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
      Conversations['sessions'],
      | 'createSession'
      | 'deleteSession'
      | 'listSessions'
      | 'loadSession'
      | 'listSteering'
      | 'getSessionDiagnostics'
      | 'updateFollowUps'
      | 'renameSession'
    >
    respondToPermission: Conversations['respondToPermission']
  }
  mainWindow: Pick<MainWindowService, 'isTrustedRendererUrl'>
  preference: Pick<
    PreferenceService,
    'getThemeState' | 'setAppearancePreference' | 'setThemePreferences'
  >
  models: Pick<
    Models,
    'addModel' | 'discoverModels' | 'getLibrary' | 'saveLibrary' | 'syncModels' | 'testModel'
  >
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
  { conversations, mainWindow, preference, models, workspace, mcp }: IpcServices,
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
    abortAllTurns: (ownerId) => conversations.agent.abortAllTurns(ownerId),
    cancelCompaction: (sessionId) => conversations.agent.cancelCompaction(sessionId)
  })

  registerInvokeChannels(dependencies.ipcMain, getCallingWindow, {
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

    [IpcChannel.Appearance_SetPreference]: (input) => preference.setAppearancePreference(input),
    [IpcChannel.Appearance_GetThemeState]: () => preference.getThemeState(),
    [IpcChannel.Appearance_SetThemePreferences]: (input) => preference.setThemePreferences(input),

    [IpcChannel.Attachments_PickCodeDocuments]: (_input, { window }) =>
      pickCodeDocuments(window, dependencies),

    [IpcChannel.Chat_StartTurn]: (request, { event }) => {
      const ownerId = String(event.sender.id)
      const { emitTurnEvent, emitTitleUpdate } = senderGate.connectTurn(event)
      conversations.agent.startTurn({ ownerId, request }, emitTurnEvent, emitTitleUpdate)
    },
    [IpcChannel.Chat_GetSkillCatalog]: async ({ projectId }) => {
      if (!projectId) return { skills: [], diagnostics: [] }
      return workspace.skillCatalog(projectId)
    },
    [IpcChannel.Chat_GetCapabilities]: (sessionId) =>
      conversations.agent.getCapabilities(sessionId),
    [IpcChannel.Chat_RespondToPermission]: (response, { event }) =>
      conversations.respondToPermission(String(event.sender.id), response),
    [IpcChannel.Chat_SteerTurn]: (request, { event }) =>
      conversations.agent.steerTurn({ ownerId: String(event.sender.id), request }),
    [IpcChannel.Chat_ListSteering]: (sessionId) => conversations.sessions.listSteering(sessionId),
    [IpcChannel.Chat_AbortTurn]: (requestId, { event }) =>
      conversations.agent.abortTurn({ ownerId: String(event.sender.id), requestId }),

    [IpcChannel.Sessions_SetThinkingEffort]: ({ sessionId, thinkingEffort }) =>
      conversations.agent.setSessionThinkingEffort(sessionId, thinkingEffort),
    [IpcChannel.Sessions_SetModelEntry]: ({ sessionId, modelEntryId }) =>
      conversations.agent.setSessionModelEntry(sessionId, modelEntryId),
    [IpcChannel.Sessions_Compact]: (request, { event }) =>
      senderGate.runCompaction(event, request, () =>
        conversations.agent.compact(request.sessionId)
      ),
    [IpcChannel.Sessions_CancelCompact]: (request, { event }) =>
      senderGate.cancelCompaction(event, request),
    [IpcChannel.Sessions_List]: () => conversations.sessions.listSessions(),
    [IpcChannel.Sessions_Create]: ({ title, projectId }) => {
      const context = projectId
        ? workspace.getActiveProjectContext(projectId)
        : workspace.getDefaultWorkspaceContext()

      return conversations.sessions.createSession({
        title,
        defaultProfile: null,
        projectId: context.projectId,
        cwd: context.rootPath
      })
    },
    [IpcChannel.Sessions_Delete]: (sessionId) => conversations.sessions.deleteSession(sessionId),
    [IpcChannel.Sessions_Load]: (sessionId) => conversations.sessions.loadSession(sessionId),
    [IpcChannel.Sessions_Diagnostics]: (id) => conversations.sessions.getSessionDiagnostics(id),
    [IpcChannel.Sessions_FollowUps]: (input) => conversations.sessions.updateFollowUps(input),
    [IpcChannel.Sessions_Rename]: ({ sessionId, title }) =>
      conversations.sessions.renameSession(sessionId, title),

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
