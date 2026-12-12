import { open, stat as statFile } from 'node:fs/promises'
import { IpcChannel } from '@shared/IpcChannel'
import type { InvokeChannel } from '@shared/ipc/contracts'
import {
  BrowserWindow,
  dialog,
  type IpcMain,
  type IpcMainInvokeEvent,
  ipcMain,
  shell
} from 'electron'
import type { Conversations } from './ai/conversation'
import type { Models } from './ai/models'
import type { McpServers } from './ai/mcp/servers'
import type { Workspaces } from './ai/workspace'
import { TurnSenderGate } from './ipc/turn-sender-gate'
import {
  type CodeDocumentPickerDependencies,
  pickCodeDocuments
} from './attachments/code-document-picker'
import { type ChannelDefinition, registerChannel } from './ipc/define-channel'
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
  conversations: Pick<
    Conversations,
    | 'abortAllTurns'
    | 'abortTurn'
    | 'startTurn'
    | 'steerTurn'
    | 'listSteering'
    | 'respondToPermission'
    | 'getCapabilities'
    | 'setSessionModelEntry'
    | 'setSessionThinkingEffort'
    | 'compact'
    | 'cancelCompaction'
    | 'createSession'
    | 'deleteSession'
    | 'listSessions'
    | 'loadSession'
    | 'getSessionDiagnostics'
    | 'updateFollowUps'
    | 'renameSession'
  >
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
    | 'getProjectContext'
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
      throw new Error('Untrusted window control sender')
    }

    const window = dependencies.getWindow(event.sender)

    if (!window) {
      throw new Error('Window not found')
    }

    return window
  }
  const senderGate = new TurnSenderGate()
  const register = <C extends InvokeChannel>(definition: ChannelDefinition<C>): void =>
    registerChannel(dependencies.ipcMain, getCallingWindow, definition)

  register({ channel: IpcChannel.Mcp_List, handle: () => mcp.list() })
  register({
    channel: IpcChannel.Mcp_Discover,
    handle: async (server, { window }) => {
      if (
        server.transport === 'stdio' &&
        !(await dependencies.confirmMcpProgram(window, server.command, server.args))
      )
        return null
      return mcp.discover(server)
    }
  })
  register({ channel: IpcChannel.Mcp_Save, handle: (server) => mcp.save(server) })
  register({ channel: IpcChannel.Mcp_Remove, handle: (id) => mcp.remove(id) })

  register({
    channel: IpcChannel.Skills_List,
    invalidMessage: 'Invalid skill catalog request',
    handle: async ({ projectId }) => {
      if (!projectId) return { skills: [], diagnostics: [] }
      return workspace.skillSettingsCatalog(projectId)
    }
  })
  register({
    channel: IpcChannel.Skills_ReadDocument,
    invalidMessage: 'Invalid skill document request',
    handle: async ({ projectId, skillId }) => {
      return workspace.readSkillDocument(projectId, skillId)
    }
  })

  register({
    channel: IpcChannel.WindowControls_Close,
    handle: (_input, { window }) => window.close()
  })
  register({
    channel: IpcChannel.WindowControls_IsFocused,
    handle: (_input, { window }) => window.isFocused()
  })
  register({
    channel: IpcChannel.WindowControls_IsFullscreen,
    handle: (_input, { window }) => window.isFullScreen()
  })
  register({
    channel: IpcChannel.WindowControls_IsMaximized,
    handle: (_input, { window }) => window.isMaximized()
  })
  register({
    channel: IpcChannel.WindowControls_Maximize,
    handle: (_input, { window }) => window.maximize()
  })
  register({
    channel: IpcChannel.WindowControls_Minimize,
    handle: (_input, { window }) => window.minimize()
  })
  register({
    channel: IpcChannel.WindowControls_ToggleFullscreen,
    handle: (_input, { window }) => window.setFullScreen(!window.isFullScreen())
  })
  register({
    channel: IpcChannel.WindowControls_Unmaximize,
    handle: (_input, { window }) => window.unmaximize()
  })

  register({
    channel: IpcChannel.Appearance_SetPreference,
    invalidMessage: 'Invalid appearance preference',
    handle: (input) => preference.setAppearancePreference(input)
  })
  register({
    channel: IpcChannel.Appearance_GetThemeState,
    handle: () => preference.getThemeState()
  })
  register({
    channel: IpcChannel.Appearance_SetThemePreferences,
    invalidMessage: 'Invalid theme preferences',
    handle: (input) => preference.setThemePreferences(input)
  })

  register({
    channel: IpcChannel.Attachments_PickCodeDocuments,
    handle: (_input, { window }) => pickCodeDocuments(window, dependencies)
  })

  register({
    channel: IpcChannel.Chat_StartTurn,
    invalidMessage: 'Invalid turn request',
    handle: (request, { event }) => {
      const ownerId = String(event.sender.id)
      const { emitTurnEvent, emitTitleUpdate } = senderGate.connect(event, (owner) =>
        conversations.abortAllTurns(owner)
      )
      conversations.startTurn({ ownerId, request }, emitTurnEvent, emitTitleUpdate)
    }
  })
  register({
    channel: IpcChannel.Chat_GetSkillCatalog,
    invalidMessage: 'Invalid skill catalog request',
    handle: async ({ projectId }) => {
      if (!projectId) return { skills: [], diagnostics: [] }
      return workspace.skillCatalog(projectId)
    }
  })
  register({
    channel: IpcChannel.Chat_GetCapabilities,
    handle: (sessionId) => conversations.getCapabilities(sessionId)
  })
  register({
    channel: IpcChannel.Chat_RespondToPermission,
    invalidMessage: 'Invalid tool approval response',
    handle: (response, { event }) =>
      conversations.respondToPermission(String(event.sender.id), response)
  })
  register({
    channel: IpcChannel.Chat_SteerTurn,
    invalidMessage: 'Invalid steering request',
    handle: (request, { event }) =>
      conversations.steerTurn({ ownerId: String(event.sender.id), request })
  })
  register({
    channel: IpcChannel.Chat_ListSteering,
    invalidMessage: 'Invalid session ID',
    handle: (sessionId) => conversations.listSteering(sessionId)
  })
  register({
    channel: IpcChannel.Chat_AbortTurn,
    invalidMessage: 'Invalid turn request',
    handle: (requestId, { event }) =>
      conversations.abortTurn({ ownerId: String(event.sender.id), requestId })
  })
  register({
    channel: IpcChannel.Sessions_SetThinkingEffort,
    invalidMessage: 'Invalid session thinking effort',
    handle: ({ sessionId, thinkingEffort }) =>
      conversations.setSessionThinkingEffort(sessionId, thinkingEffort)
  })
  register({
    channel: IpcChannel.Sessions_SetModelEntry,
    invalidMessage: 'Invalid session model',
    handle: ({ sessionId, modelEntryId }) =>
      conversations.setSessionModelEntry(sessionId, modelEntryId)
  })

  const summaries = new Map<string, { ownerId: number; requestId: string }>()
  const summarySenders = new Set<number>()
  register({
    channel: IpcChannel.Sessions_Compact,
    invalidMessage: 'Invalid summary request',
    handle: async ({ sessionId, requestId }, { event }) => {
      if (summaries.has(sessionId))
        throw new Error('A summary is already running for this session.')
      const operation = { ownerId: event.sender.id, requestId }
      summaries.set(sessionId, operation)
      if (!summarySenders.has(event.sender.id)) {
        summarySenders.add(event.sender.id)
        const cancelOwnedSummaries = (): void => {
          for (const [id, pending] of summaries) {
            if (pending.ownerId !== event.sender.id) continue
            void conversations.cancelCompaction(id).catch((error: Error) => {
              console.error(
                'Could not settle a conversation summary after renderer teardown.',
                error
              )
            })
          }
        }
        event.sender.on('render-process-gone', cancelOwnedSummaries)
        event.sender.on('did-start-navigation', (details) => {
          if (details.isMainFrame && !details.isSameDocument) cancelOwnedSummaries()
        })
        event.sender.once('destroyed', () => {
          summarySenders.delete(event.sender.id)
          cancelOwnedSummaries()
        })
      }
      try {
        return await conversations.compact(sessionId)
      } finally {
        if (summaries.get(sessionId) === operation) summaries.delete(sessionId)
      }
    }
  })
  register({
    channel: IpcChannel.Sessions_CancelCompact,
    invalidMessage: 'Invalid summary cancellation request',
    handle: async ({ sessionId, requestId }, { event }) => {
      const operation = summaries.get(sessionId)
      if (!operation || operation.requestId !== requestId) return
      if (operation.ownerId !== event.sender.id)
        throw new Error('This summary belongs to another window. Cancel it in that window.')
      await conversations.cancelCompaction(sessionId)
    }
  })
  register({
    channel: IpcChannel.Sessions_List,
    handle: () => conversations.listSessions()
  })
  register({
    channel: IpcChannel.Sessions_Create,
    invalidMessage: 'Invalid session request',
    handle: ({ title, projectId }) => {
      const context = projectId
        ? workspace.getActiveProjectContext(projectId)
        : workspace.getDefaultWorkspaceContext()

      return conversations.createSession({
        title,
        defaultProfile: null,
        projectId: context.projectId,
        cwd: context.rootPath
      })
    }
  })
  register({
    channel: IpcChannel.Sessions_Delete,
    invalidMessage: 'Invalid session ID',
    handle: (sessionId) => conversations.deleteSession(sessionId)
  })
  register({
    channel: IpcChannel.Sessions_Load,
    invalidMessage: 'Invalid session ID',
    handle: (sessionId) => conversations.loadSession(sessionId)
  })
  register({
    channel: IpcChannel.Sessions_Diagnostics,
    handle: (id) => conversations.getSessionDiagnostics(id)
  })
  register({
    channel: IpcChannel.Sessions_FollowUps,
    invalidMessage: 'Invalid follow-up queue request',
    handle: (input) => conversations.updateFollowUps(input)
  })
  register({
    channel: IpcChannel.Sessions_Rename,
    invalidMessage: 'Invalid session rename',
    handle: ({ sessionId, title }) => conversations.renameSession(sessionId, title)
  })

  register({
    channel: IpcChannel.Workspaces_List,
    handle: () => workspace.listProjects()
  })
  register({
    channel: IpcChannel.Workspaces_AddFromDialog,
    handle: (_input, { window }) =>
      dependencies
        .pickDirectory(window)
        .then((directoryPath) => (directoryPath ? workspace.addProject(directoryPath) : undefined))
  })
  register({
    channel: IpcChannel.Workspaces_SetDefault,
    invalidMessage: 'Invalid workspace project ID',
    handle: (projectId) => workspace.setDefaultProject(projectId)
  })
  register({
    channel: IpcChannel.Workspaces_Rename,
    invalidMessage: 'Invalid workspace project rename',
    handle: ({ projectId, name }) => workspace.renameProject(projectId, name)
  })
  register({
    channel: IpcChannel.Workspaces_Reveal,
    invalidMessage: 'Invalid workspace project ID',
    handle: async (projectId) => {
      const error = await dependencies.openPath(
        workspace.getActiveProjectContext(projectId).rootPath
      )
      if (error) throw new Error('Unable to open workspace folder')
    }
  })
  register({
    channel: IpcChannel.Workspaces_Archive,
    invalidMessage: 'Invalid workspace project ID',
    handle: (projectId) => workspace.archiveProject(projectId)
  })

  register({
    channel: IpcChannel.Providers_GetLibrary,
    handle: () => models.getLibrary()
  })
  register({
    channel: IpcChannel.Providers_SaveLibrary,
    invalidMessage: 'Invalid provider library',
    handle: (library) => models.saveLibrary(library)
  })
  register({
    channel: IpcChannel.Providers_DiscoverModels,
    invalidMessage: 'Invalid provider configuration',
    handle: (configuration) => models.discoverModels(configuration)
  })
  register({
    channel: IpcChannel.Providers_SyncModels,
    invalidMessage: 'Invalid provider models',
    handle: (request) => models.syncModels(request)
  })
  register({
    channel: IpcChannel.Providers_AddModel,
    invalidMessage: 'Invalid provider model',
    handle: (request) => models.addModel(request)
  })
  register({
    channel: IpcChannel.Providers_TestModel,
    invalidMessage: 'Invalid provider model test',
    handle: (request) => models.testModel(request)
  })
}

export { registerIpc }
