import type { McpServers } from '@main/ai/mcp'
import type { Memories } from '@main/ai/memory'
import type { Models } from '@main/ai/models'
import type { SessionHost } from '@main/ai/session'
import type { Workspaces } from '@main/ai/workspace'
import type { CodeDocumentPickerDependencies } from '@main/desktop/attachments/code-document-picker'
import type { OpenExternalAppInput } from '@main/desktop/external-apps'
import type { AppearancePreferences } from '@main/desktop/settings/appearance'
import type { PreferencesStore } from '@main/desktop/settings/preferences'
import type { SystemSettings } from '@main/desktop/settings/system-settings'
import type { TaskScheduler } from '@main/desktop/tasks/scheduler'
import type { WorkspaceTerminalManager } from '@main/desktop/terminal'
import type { DesktopActivity } from '@main/desktop/window/activity'
import type { MainWindow } from '@main/desktop/window/main-window'
import type { SecretVault } from '@main/security/secret-vault'
import type { InvokeChannel } from '@shared/ipc/contracts'
import type { ExternalAppDescriptor } from '@shared/ipc/schemas/external-apps'
import type { SkillImportDialogRequest } from '@shared/ipc/schemas/skill-settings'
import type { BrowserWindow, IpcMain } from 'electron'

import type { InvokeHandlers } from '../transport/define-channel'

type IpcMainRegistrar = Pick<IpcMain, 'handle'>

type ExternalAppsGateway = {
  readonly list: () => Promise<readonly ExternalAppDescriptor[]>
  readonly open: (input: OpenExternalAppInput) => Promise<void>
}

type WorkspaceTerminalService = Pick<
  WorkspaceTerminalManager,
  'list' | 'create' | 'attach' | 'write' | 'resize' | 'kill' | 'restart' | 'subscribe'
>

type IpcDependencies = CodeDocumentPickerDependencies<BrowserWindow> & {
  confirmMcpProgram: (window: BrowserWindow, command: string, args: string[]) => Promise<boolean>
  getWindow: typeof BrowserWindow.fromWebContents
  ipcMain: IpcMainRegistrar
  openPath: (fullPath: string) => Promise<string>
  showItemInFolder: (fullPath: string) => void
  pickDirectory: (window: BrowserWindow) => Promise<string | undefined>
  pickSkillImportSource: (
    window: BrowserWindow,
    kind?: SkillImportDialogRequest['kind']
  ) => Promise<string | undefined>
  externalApps: ExternalAppsGateway
}

interface IpcServices {
  activity: Pick<DesktopActivity, 'begin' | 'end' | 'observe' | 'sync'>
  preferences: Pick<PreferencesStore, 'get' | 'update' | 'migrateLegacy' | 'patchDesktop'>
  tasks: Pick<TaskScheduler, 'manage'>
  terminal: WorkspaceTerminalService
  secretVault: Pick<SecretVault, 'manage'>
  systemSettings: Pick<SystemSettings<BrowserWindow>, 'manage'>
  memories: Pick<Memories, 'manage' | 'getSourceAnchor'>
  mcp: Pick<
    McpServers,
    | 'list'
    | 'save'
    | 'discover'
    | 'remove'
    | 'getSecretConsumers'
    | 'invalidateSecret'
    | 'marketplace'
    | 'disconnect'
  >
  sessionHost: {
    manageSession: SessionHost['manageSession']
    updateExecutionModes: SessionHost['updateExecutionModes']
    listApprovalGrants: SessionHost['listApprovalGrants']
    revokeApprovalGrant: SessionHost['revokeApprovalGrant']
    revokeAllApprovalGrants: SessionHost['revokeAllApprovalGrants']
    getContainmentStatus: SessionHost['getContainmentStatus']
    onApprovalGrantsChanged: SessionHost['onApprovalGrantsChanged']
    listSubagentRuns: SessionHost['listSubagentRuns']
    getSubagentRunDetail: SessionHost['getSubagentRunDetail']
    steerSubagent: SessionHost['steerSubagent']
    wrapUpSubagent: SessionHost['wrapUpSubagent']
    abortSubagent: SessionHost['abortSubagent']
    resumeSubagent: SessionHost['resumeSubagent']
    inspectSubagentWorktreeDiff: SessionHost['inspectSubagentWorktreeDiff']
    mergeSubagentWorktree: SessionHost['mergeSubagentWorktree']
    discardSubagentWorktree: SessionHost['discardSubagentWorktree']
    subscribeSubagentEvents: SessionHost['subscribeSubagentEvents']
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
      | 'getSessionCacheDiagnostics'
      | 'getSessionContextProjections'
      | 'getStepContextProjectionDetail'
      | 'readArtifactPreview'
      | 'getSessionPlanState'
      | 'toolRecovery'
      | 'updateFollowUps'
      | 'renameSession'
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
    | 'addModel'
    | 'discoverModels'
    | 'getLibrary'
    | 'saveLibrary'
    | 'syncModels'
    | 'testModel'
    | 'getSecretConsumers'
    | 'invalidateCache'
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
    | 'listFiles'
    | 'readFilePreview'
    | 'gitChanges'
    | 'gitFileDiff'
    | 'resolveOpenTarget'
    | 'listSkillSources'
    | 'validateSkill'
    | 'saveSkill'
    | 'deleteSkill'
    | 'resolveSkillOpenPath'
    | 'previewSkillImport'
  >
}

type DomainHandlers<C extends InvokeChannel> = Pick<InvokeHandlers, C>

export type { DomainHandlers, IpcDependencies, IpcServices }
