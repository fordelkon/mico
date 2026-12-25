import { open, stat as statFile } from 'node:fs/promises'
import type { McpServers } from '@main/ai/mcp'
import type { Memories } from '@main/ai/memory'
import type { Models } from '@main/ai/models'
import type { SessionHost } from '@main/ai/session'
import type { Workspaces } from '@main/ai/workspace'
import {
  type CodeDocumentPickerDependencies,
  pickCodeDocuments
} from '@main/attachments/code-document-picker'
import type { DesktopActivity } from '@main/desktop/activity'
import type { AppearancePreferences } from '@main/desktop/appearance-preferences'
import {
  detectExternalApps,
  type OpenExternalAppInput,
  openInExternalApp
} from '@main/desktop/external-apps'
import type { MainWindow } from '@main/desktop/main-window'
import type { PreferencesStore } from '@main/desktop/preferences'
import type { TaskScheduler } from '@main/desktop/task-scheduler'
import type { WorkspaceTerminalManager } from '@main/desktop/workspace-terminal'
import type { SecretVault } from '@main/security/secret-vault'
import { IpcChannel } from '@shared/IpcChannel'
import type { ExternalAppDescriptor } from '@shared/ipc/schemas/external-apps'
import type {
  McpMarketplaceRequest,
  McpMarketplaceResponse,
  McpSavedServer
} from '@shared/ipc/schemas/mcp'
import type { SecretConsumer } from '@shared/ipc/schemas/secrets'
import type {
  SkillDeleteRequest,
  SkillImportPreview,
  SkillOpenFolderRequest,
  SkillSaveRequest,
  SkillSaveResult,
  SkillSourceInfo,
  SkillValidateRequest,
  SkillValidationResult
} from '@shared/ipc/schemas/skill-settings'
import {
  BrowserWindow,
  dialog,
  type IpcMain,
  type IpcMainInvokeEvent,
  ipcMain,
  shell
} from 'electron'
import { registerInvokeChannels, sendIpcEvent } from './define-channel'
import { manageMemory } from './memory'
import { RendererSenderGate } from './renderer-sender-gate'
import { manageSecrets } from './secrets'
import type { SystemSettings } from './system-settings'

type IpcMainRegistrar = Pick<IpcMain, 'handle'>
type ExternalAppsGateway = {
  readonly list: () => Promise<readonly ExternalAppDescriptor[]>
  readonly open: (input: OpenExternalAppInput) => Promise<void>
}
type WorkspaceTerminalService = Pick<
  WorkspaceTerminalManager,
  'list' | 'create' | 'attach' | 'write' | 'resize' | 'kill' | 'restart' | 'subscribe'
>
type IpcDependencies = CodeDocumentPickerDependencies & {
  confirmMcpProgram: (window: BrowserWindow, command: string, args: string[]) => Promise<boolean>
  getWindow: typeof BrowserWindow.fromWebContents
  ipcMain: IpcMainRegistrar
  openPath: (fullPath: string) => Promise<string>
  showItemInFolder?: (fullPath: string) => void
  pickDirectory: (window: BrowserWindow) => Promise<string | undefined>
  pickSkillImportSource?: (window: BrowserWindow) => Promise<string | undefined>
  externalApps?: ExternalAppsGateway
}

interface IpcServices {
  activity: Pick<DesktopActivity, 'begin' | 'end' | 'observe' | 'sync'>
  preferences: Pick<PreferencesStore, 'get' | 'update'> &
    Partial<Pick<PreferencesStore, 'migrateLegacy' | 'patchDesktop'>>
  tasks?: Pick<TaskScheduler, 'manage'>
  terminal?: WorkspaceTerminalService
  secretVault?: Pick<SecretVault, 'manage'>
  systemSettings: Pick<SystemSettings, 'manage'>
  memories: Pick<Memories, 'manage' | 'getSourceAnchor'>
  mcp: Pick<McpServers, 'list' | 'save' | 'discover' | 'remove'> &
    Partial<Pick<McpServers, 'getSecretConsumers' | 'invalidateSecret'>> & {
      marketplace?: (request?: McpMarketplaceRequest) => Promise<McpMarketplaceResponse>
      disconnect?: (serverId: string) => Promise<McpSavedServer[]>
    }
  sessionHost: {
    manageSession?: SessionHost['manageSession']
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
      | 'getMemorySource'
      | 'listSteering'
      | 'getSessionDiagnostics'
      | 'updateFollowUps'
      | 'renameSession'
    > &
      Partial<
        Pick<
          SessionHost['sessions'],
          | 'getSessionCacheDiagnostics'
          | 'getSessionContextProjections'
          | 'getStepContextProjectionDetail'
          | 'readArtifactPreview'
          | 'getSessionPlanState'
          | 'toolRecovery'
        >
      >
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
  > &
    Partial<
      Pick<
        Workspaces,
        'listFiles' | 'readFilePreview' | 'gitChanges' | 'gitFileDiff' | 'resolveOpenTarget'
      >
    > & {
      listSkillSources?: (projectId?: string) => Promise<SkillSourceInfo[]>
      validateSkill?: (request: SkillValidateRequest) => Promise<SkillValidationResult>
      saveSkill?: (request: SkillSaveRequest) => Promise<SkillSaveResult>
      deleteSkill?: (request: SkillDeleteRequest) => Promise<void>
      resolveSkillOpenPath?: (
        request: SkillOpenFolderRequest
      ) => Promise<{ path: string; isFile: boolean }>
      previewSkillImport?: (projectId: string, sourcePath: string) => Promise<SkillImportPreview>
    }
}

function registerIpc(
  {
    activity,
    preferences,
    tasks,
    terminal,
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
    showItemInFolder: (fullPath) => shell.showItemInFolder(fullPath),
    externalApps: {
      list: () => detectExternalApps(),
      open: (input) =>
        openInExternalApp(input, {
          openPath: (fullPath) => shell.openPath(fullPath),
          showItemInFolder: (fullPath) => shell.showItemInFolder(fullPath)
        })
    },
    pickDirectory: async (window) => {
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
      return result.canceled ? undefined : result.filePaths[0]
    },
    pickSkillImportSource: async (window) => {
      const result = await dialog.showOpenDialog(window, {
        title: 'Import skill folder or SKILL.md',
        properties: ['openFile', 'openDirectory'],
        filters: [{ name: 'Skill Markdown', extensions: ['md'] }]
      })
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

  const terminalUnsubscribers = new Map<number, () => void>()
  const trackedTerminalSenders = new Set<number>()

  const detachTerminalSender = (senderId: number): void => {
    const unsubscribe = terminalUnsubscribers.get(senderId)
    if (!unsubscribe) return
    terminalUnsubscribers.delete(senderId)
    unsubscribe()
  }

  const requireTerminal = (): WorkspaceTerminalService => {
    if (!terminal) throw new Error('Workspace terminal is unavailable.')
    return terminal
  }

  const ensureTerminalSubscription = (event: IpcMainInvokeEvent): void => {
    if (!terminal) return
    const { sender, senderFrame } = event
    if (!senderFrame || sender.isDestroyed() || senderFrame.isDestroyed()) return

    if (!trackedTerminalSenders.has(sender.id)) {
      trackedTerminalSenders.add(sender.id)
      sender.on('render-process-gone', () => {
        detachTerminalSender(sender.id)
      })
      sender.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) {
          detachTerminalSender(sender.id)
        }
      })
      sender.once('destroyed', () => {
        trackedTerminalSenders.delete(sender.id)
        detachTerminalSender(sender.id)
      })
    }

    if (terminalUnsubscribers.has(sender.id)) return

    const unsubscribe = terminal.subscribe((terminalEvent) => {
      if (sender.isDestroyed() || senderFrame.isDestroyed()) {
        detachTerminalSender(sender.id)
        return
      }
      try {
        const delivered = sendIpcEvent(sender, IpcChannel.Terminal_Event, terminalEvent)
        if (!delivered && sender.isDestroyed()) {
          detachTerminalSender(sender.id)
        }
      } catch {
        detachTerminalSender(sender.id)
      }
    })
    terminalUnsubscribers.set(sender.id, unsubscribe)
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
    [IpcChannel.Memory_Source]: (request) => {
      if (request.projectId) workspace.getActiveProjectContext(request.projectId)
      const anchor = memories.getSourceAnchor(request)
      return anchor ? sessionHost.sessions.getMemorySource(anchor, request.projectId ?? null) : null
    },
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
    [IpcChannel.Mcp_Marketplace]: async (request) => {
      if (!mcp.marketplace) {
        throw new Error('MCP marketplace is unavailable.')
      }
      return mcp.marketplace(
        preferences.get().agents.mcp.includeOnline ? request : { ...request, includeOnline: false }
      )
    },
    [IpcChannel.Mcp_Disconnect]: async (id) => {
      if (!mcp.disconnect) {
        throw new Error('MCP disconnect is unavailable.')
      }
      return mcp.disconnect(id)
    },

    [IpcChannel.Skills_List]: async ({ projectId }) => {
      if (!projectId) return { skills: [], diagnostics: [] }
      return workspace.skillSettingsCatalog(projectId)
    },
    [IpcChannel.Skills_ReadDocument]: async ({ projectId, skillId }) =>
      workspace.readSkillDocument(projectId, skillId),
    [IpcChannel.Skills_ListSources]: async ({ projectId }) => {
      if (!workspace.listSkillSources) return []
      return workspace.listSkillSources(projectId)
    },
    [IpcChannel.Skills_Validate]: async (request) => {
      if (!workspace.validateSkill) {
        throw new Error('Skill validation is unavailable.')
      }
      return workspace.validateSkill(request)
    },
    [IpcChannel.Skills_Save]: async (request) => {
      if (!workspace.saveSkill) {
        throw new Error('Saving skills is unavailable.')
      }
      return workspace.saveSkill(request)
    },
    [IpcChannel.Skills_Delete]: async (request) => {
      if (!workspace.deleteSkill) {
        throw new Error('Deleting skills is unavailable.')
      }
      await workspace.deleteSkill(request)
    },
    [IpcChannel.Skills_OpenFolder]: async (request) => {
      if (!workspace.resolveSkillOpenPath) {
        throw new Error('Opening skill folders is unavailable.')
      }
      const target = await workspace.resolveSkillOpenPath(request)
      if (target.isFile && dependencies.showItemInFolder) {
        dependencies.showItemInFolder(target.path)
        return
      }
      const openError = await dependencies.openPath(target.path)
      if (openError) throw new Error(openError)
    },
    [IpcChannel.Skills_ImportFromDialog]: async ({ projectId, kind }, { window }) => {
      if (!workspace.previewSkillImport) {
        throw new Error('Skill import is unavailable.')
      }
      const picker =
        dependencies.pickSkillImportSource ??
        (async (win: BrowserWindow) => {
          const result = await dialog.showOpenDialog(win, {
            title: 'Import skill folder or SKILL.md',
            properties: kind === 'folder' ? ['openDirectory'] : ['openFile'],
            filters: [{ name: 'Skill Markdown', extensions: ['md'] }]
          })
          return result.canceled ? undefined : result.filePaths[0]
        })
      const selectedPath = await picker(window)
      if (!selectedPath) return null
      return workspace.previewSkillImport(projectId, selectedPath)
    },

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
    [IpcChannel.Sessions_Manage]: (request) => {
      if (!sessionHost.manageSession) throw new Error('Session controls are unavailable.')
      return sessionHost.manageSession(request)
    },
    [IpcChannel.Sessions_ToolRecovery]: (request) => {
      if (!sessionHost.sessions.toolRecovery) throw new Error('Tool recovery is unavailable.')
      return sessionHost.sessions.toolRecovery(request)
    },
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
    [IpcChannel.Sessions_ContextProjections]: (id) => {
      if (!sessionHost.sessions.getSessionContextProjections) {
        throw new Error('Session context projections are unavailable.')
      }
      return sessionHost.sessions.getSessionContextProjections(id)
    },
    [IpcChannel.Sessions_ContextProjectionDetail]: (input) => {
      if (!sessionHost.sessions.getStepContextProjectionDetail) {
        throw new Error('Step context projection details are unavailable.')
      }
      return sessionHost.sessions.getStepContextProjectionDetail(input)
    },
    [IpcChannel.Sessions_ReadArtifactPreview]: (input) => {
      if (!sessionHost.sessions.readArtifactPreview) {
        throw new Error('Session artifact preview is unavailable.')
      }
      return sessionHost.sessions.readArtifactPreview(input)
    },
    [IpcChannel.Sessions_PlanState]: (sessionId) => {
      if (!sessionHost.sessions.getSessionPlanState) {
        throw new Error('Session plan state is unavailable.')
      }
      return sessionHost.sessions.getSessionPlanState(sessionId)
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
    [IpcChannel.Workspaces_ListFiles]: (request) => {
      if (!workspace.listFiles) {
        throw new Error('Workspace file listing is unavailable.')
      }
      const { projectId, ...filters } = request
      return filters.query || filters.paths
        ? workspace.listFiles(projectId, filters)
        : workspace.listFiles(projectId)
    },
    [IpcChannel.Workspaces_ReadFilePreview]: ({ projectId, relativePath }) => {
      if (!workspace.readFilePreview) {
        throw new Error('Workspace file preview is unavailable.')
      }
      return workspace.readFilePreview(projectId, relativePath)
    },
    [IpcChannel.Workspaces_GitChanges]: (projectId) => {
      if (!workspace.gitChanges) {
        throw new Error('Workspace git changes are unavailable.')
      }
      return workspace.gitChanges(projectId)
    },
    [IpcChannel.Workspaces_GitFileDiff]: ({ projectId, relativePath }) => {
      if (!workspace.gitFileDiff) {
        throw new Error('Workspace git diff is unavailable.')
      }
      return workspace.gitFileDiff(projectId, relativePath)
    },
    [IpcChannel.Workspaces_ListExternalApps]: async () => {
      const apps = dependencies.externalApps
        ? await dependencies.externalApps.list()
        : await detectExternalApps()
      return { apps: [...apps] }
    },
    [IpcChannel.Workspaces_OpenExternal]: async ({ projectId, appId, relativePath }) => {
      if (!workspace.resolveOpenTarget) {
        throw new Error('Workspace external launch is unavailable.')
      }
      const target = await workspace.resolveOpenTarget(projectId, relativePath)
      const launchInput: OpenExternalAppInput = {
        rootPath: target.rootPath,
        targetPath: target.targetPath,
        isFile: target.isFile,
        appId
      }
      if (dependencies.externalApps) {
        await dependencies.externalApps.open(launchInput)
        return
      }
      await openInExternalApp(launchInput, {
        openPath: dependencies.openPath,
        showItemInFolder:
          dependencies.showItemInFolder ?? ((fullPath) => shell.showItemInFolder(fullPath))
      })
    },

    [IpcChannel.Terminal_List]: (projectId, { event }) => {
      const terminalManager = requireTerminal()
      ensureTerminalSubscription(event)
      return { sessions: [...terminalManager.list(projectId)] }
    },
    [IpcChannel.Terminal_Create]: (request, { event }) => {
      const terminalManager = requireTerminal()
      ensureTerminalSubscription(event)
      const context = workspace.getActiveProjectContext(request.projectId)
      return terminalManager.create({
        projectId: context.projectId,
        cwd: context.rootPath,
        name: request.name,
        cols: request.cols,
        rows: request.rows
      })
    },
    [IpcChannel.Terminal_Attach]: (sessionId, { event }) => {
      const terminalManager = requireTerminal()
      ensureTerminalSubscription(event)
      return terminalManager.attach(sessionId)
    },
    [IpcChannel.Terminal_Write]: ({ sessionId, data }) => {
      requireTerminal().write(sessionId, data)
    },
    [IpcChannel.Terminal_Resize]: ({ sessionId, cols, rows }) => {
      requireTerminal().resize(sessionId, cols, rows)
    },
    [IpcChannel.Terminal_Kill]: (sessionId) => {
      requireTerminal().kill(sessionId)
    },
    [IpcChannel.Terminal_Restart]: (sessionId, { event }) => {
      const terminalManager = requireTerminal()
      ensureTerminalSubscription(event)
      return terminalManager.restart(sessionId)
    },

    [IpcChannel.Providers_GetLibrary]: () => models.getLibrary(),
    [IpcChannel.Providers_SaveLibrary]: (library) => models.saveLibrary(library),
    [IpcChannel.Providers_DiscoverModels]: (configuration) => models.discoverModels(configuration),
    [IpcChannel.Providers_SyncModels]: (request) => models.syncModels(request),
    [IpcChannel.Providers_AddModel]: (request) => models.addModel(request),
    [IpcChannel.Providers_TestModel]: (request) => models.testModel(request)
  })
}

export { registerIpc }
