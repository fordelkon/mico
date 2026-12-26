import {
  ModelEntryIdSchema,
  ModelReasoningCapabilitiesSchema,
  PermissionResponseSchema,
  PersistedSessionSchema,
  ProjectIdSchema,
  SessionIdSchema,
  SessionSummarySchema,
  SessionTitleSchema,
  SkillCatalogRequestSchema,
  SkillCatalogSchema,
  SkillDocumentRequestSchema,
  SkillDocumentSchema,
  SteeringReceiptSchema,
  ThinkingSelectionSchema,
  TurnRequestIdSchema,
  TurnStartRequestSchema,
  TurnSteerRequestSchema,
  TurnStreamEventSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import { AppearancePreferenceSchema } from '../data/schemas/preference'
import {
  ModelEntrySchema,
  ProviderConfigurationSchema,
  ProviderLibraryDraftSchema,
  ProviderLibrarySchema
} from '../data/schemas/provider'
import { ThemePreferencesSchema, ThemeStateSchema } from '../data/schemas/theme'
import { WorkspaceProjectSchema } from '../data/schemas/workspace'
import { IpcChannel, ipcManifest } from '../IpcChannel'
import {
  AgentsAbortRequestSchema,
  AgentsDiscardWorktreeRequestSchema,
  AgentsDiscardWorktreeResponseSchema,
  AgentsGetRunDetailRequestSchema,
  AgentsGetRunDetailResponseSchema,
  AgentsListRunsRequestSchema,
  AgentsListRunsResponseSchema,
  AgentsMergeWorktreeRequestSchema,
  AgentsMergeWorktreeResponseSchema,
  AgentsResumeRequestSchema,
  AgentsSteerRequestSchema,
  AgentsSteerResponseSchema,
  AgentsStopResponseSchema,
  AgentsWorktreeDiffRequestSchema,
  AgentsWorktreeDiffResponseSchema,
  AgentsWrapUpRequestSchema,
  SubagentIpcEventSchema
} from './schemas/agents'
import {
  ApprovalGrantsChangedEventSchema,
  ApprovalGrantsListSchema,
  GetContainmentStatusRequestSchema,
  ListApprovalGrantsRequestSchema,
  RevokeAllGrantsRequestSchema,
  RevokeAllGrantsResultSchema,
  RevokeGrantRequestSchema,
  RevokeGrantResultSchema,
  SandboxContainmentStatusSchema
} from './schemas/approvals'
import { CodeDocumentPartsSchema } from './schemas/attachments'
import {
  ContextProjectionArtifactPreviewSchema,
  ContextProjectionArtifactRequestSchema,
  ContextProjectionDetailRequestSchema,
  ContextProjectionSnapshotSchema,
  SessionContextProjectionsSchema
} from './schemas/context-projection'
import { SessionCacheDiagnosticsSchema, SessionDiagnosticsSchema } from './schemas/diagnostics'
import {
  WorkspaceExternalAppsSchema,
  WorkspaceOpenExternalRequestSchema
} from './schemas/external-apps'
import { FollowUpRequestSchema, FollowUpsSchema } from './schemas/follow-ups'
import {
  McpDiscoverySchema,
  McpDiscoveryRequestSchema,
  McpMarketplaceRequestSchema,
  McpMarketplaceResponseSchema,
  McpServerIdSchema,
  McpServerSchema,
  McpServersSchema
} from './schemas/mcp'
import {
  MemoryRequestSchema,
  MemoryResultSchema,
  MemorySourceRequestSchema,
  MemorySourceSchema
} from './schemas/memory'
import { SessionPlanStateSchema } from './schemas/plan-state'
import { SessionActionSchema, SessionOverviewSchema } from './schemas/session-actions'
import { ToolRecoveryRequestSchema, ToolRecoveryStateSchema } from './schemas/tool-recovery'
import {
  LegacyPreferencesMigrationSchema,
  PreferencePatchSchema,
  PreferencesSchema
} from './schemas/preferences'
import {
  AddModelRequestSchema,
  DiscoveredModelSchema,
  ProviderTestResultSchema,
  SyncModelsRequestSchema,
  TestModelRequestSchema
} from './schemas/providers'

import { SecretRequestSchema, SecretViewSchema } from './schemas/secrets'
import {
  CompactionOutcomeSchema,
  CompactionRequestSchema,
  CreateSessionRequestSchema,
  SetSessionExecutionModesRequestSchema
} from './schemas/sessions'
import {
  SkillDeleteRequestSchema,
  SkillImportDialogRequestSchema,
  SkillImportPreviewSchema,
  SkillOpenFolderRequestSchema,
  SkillSaveRequestSchema,
  SkillSaveResultSchema,
  SkillSourcesRequestSchema,
  SkillSourcesResponseSchema,
  SkillValidateRequestSchema,
  SkillValidationResultSchema
} from './schemas/skill-settings'
import { SystemSettingsRequestSchema, SystemSettingsResultSchema } from './schemas/system-settings'
import { TasksRequestSchema, TasksViewSchema, TaskTriggeredEventSchema } from './schemas/tasks'
import {
  TerminalAttachResponseSchema,
  TerminalCreateRequestSchema,
  TerminalEventSchema,
  TerminalListResponseSchema,
  TerminalResizeRequestSchema,
  TerminalSessionIdSchema,
  TerminalWriteRequestSchema
} from './schemas/terminal'
import {
  WorkspaceFilePreviewRequestSchema,
  WorkspaceFilePreviewSchema,
  WorkspaceFileTreeSchema,
  WorkspaceFilesRequestSchema,
  WorkspaceGitChangesSchema,
  WorkspaceGitFileDiffRequestSchema,
  WorkspaceGitFileDiffSchema
} from './schemas/workspace-inspector'

const empty = z.undefined()
const completion = z.void()

type ValueOf<T> = T[keyof T]
type InvokeManifest = typeof ipcManifest.invoke
type EventManifest = typeof ipcManifest.events
type AckManifest = typeof ipcManifest.ackEvents

type InvokeChannel = ValueOf<{ [D in keyof InvokeManifest]: ValueOf<InvokeManifest[D]> }>
type EventChannel = ValueOf<{ [D in keyof EventManifest]: ValueOf<EventManifest[D]> }>
type AckChannel = ValueOf<{
  [D in keyof AckManifest]: ValueOf<{
    [M in keyof AckManifest[D]]: AckManifest[D][M] extends { request: infer R; ack: infer A }
      ? R | A
      : never
  }>
}>

type InvokeContractEntry = {
  input: z.ZodType
  output: z.ZodType
  invalidMessage?: string
}

/** One canonical request, result, and error-copy contract for every renderer invoke channel. */
const invokeContracts = {
  [IpcChannel.Preferences_Get]: { input: empty, output: PreferencesSchema },
  [IpcChannel.Preferences_Update]: { input: PreferencePatchSchema, output: PreferencesSchema },
  [IpcChannel.Preferences_MigrateLegacy]: {
    input: LegacyPreferencesMigrationSchema,
    output: PreferencesSchema
  },
  [IpcChannel.Tasks_Manage]: { input: TasksRequestSchema, output: TasksViewSchema },
  [IpcChannel.Secrets_Manage]: { input: SecretRequestSchema, output: SecretViewSchema },
  [IpcChannel.Memory_Manage]: { input: MemoryRequestSchema, output: MemoryResultSchema },
  [IpcChannel.Memory_Source]: {
    input: MemorySourceRequestSchema,
    output: MemorySourceSchema.nullable()
  },
  [IpcChannel.SystemSettings_Manage]: {
    input: SystemSettingsRequestSchema,
    output: SystemSettingsResultSchema
  },
  [IpcChannel.Sessions_Diagnostics]: { input: SessionIdSchema, output: SessionDiagnosticsSchema },
  [IpcChannel.Sessions_CacheDiagnostics]: {
    input: SessionIdSchema,
    output: SessionCacheDiagnosticsSchema
  },
  [IpcChannel.Sessions_ContextProjections]: {
    input: SessionIdSchema,
    output: SessionContextProjectionsSchema,
    invalidMessage: 'Invalid session ID'
  },
  [IpcChannel.Sessions_ContextProjectionDetail]: {
    input: ContextProjectionDetailRequestSchema,
    output: ContextProjectionSnapshotSchema.nullable(),
    invalidMessage: 'Invalid context projection request'
  },
  [IpcChannel.Sessions_ReadArtifactPreview]: {
    input: ContextProjectionArtifactRequestSchema,
    output: ContextProjectionArtifactPreviewSchema.nullable(),
    invalidMessage: 'Invalid artifact preview request'
  },
  [IpcChannel.Sessions_Manage]: { input: SessionActionSchema, output: SessionOverviewSchema },
  [IpcChannel.Sessions_ToolRecovery]: {
    input: ToolRecoveryRequestSchema,
    output: ToolRecoveryStateSchema
  },
  [IpcChannel.Sessions_PlanState]: {
    input: SessionIdSchema,
    output: SessionPlanStateSchema,
    invalidMessage: 'Invalid session ID'
  },
  [IpcChannel.Mcp_List]: { input: empty, output: McpServersSchema },
  [IpcChannel.Mcp_Discover]: {
    input: McpDiscoveryRequestSchema,
    output: McpDiscoverySchema.nullable()
  },
  [IpcChannel.Mcp_CancelDiscovery]: { input: z.uuid(), output: empty },
  [IpcChannel.Mcp_Save]: { input: McpServerSchema, output: McpServersSchema },
  [IpcChannel.Mcp_Remove]: { input: McpServerIdSchema, output: McpServersSchema },
  [IpcChannel.Mcp_Marketplace]: {
    input: McpMarketplaceRequestSchema,
    output: McpMarketplaceResponseSchema
  },
  [IpcChannel.Mcp_Disconnect]: { input: McpServerIdSchema, output: McpServersSchema },
  [IpcChannel.Skills_List]: {
    input: SkillCatalogRequestSchema,
    output: SkillCatalogSchema,
    invalidMessage: 'Invalid skill catalog request'
  },
  [IpcChannel.Skills_ReadDocument]: {
    input: SkillDocumentRequestSchema,
    output: SkillDocumentSchema,
    invalidMessage: 'Invalid skill document request'
  },
  [IpcChannel.Skills_ListSources]: {
    input: SkillSourcesRequestSchema,
    output: SkillSourcesResponseSchema,
    invalidMessage: 'Invalid skill sources request'
  },
  [IpcChannel.Skills_Validate]: {
    input: SkillValidateRequestSchema,
    output: SkillValidationResultSchema,
    invalidMessage: 'Invalid skill validation request'
  },
  [IpcChannel.Skills_Save]: {
    input: SkillSaveRequestSchema,
    output: SkillSaveResultSchema,
    invalidMessage: 'Invalid skill save request'
  },
  [IpcChannel.Skills_Delete]: {
    input: SkillDeleteRequestSchema,
    output: completion,
    invalidMessage: 'Invalid skill delete request'
  },
  [IpcChannel.Skills_OpenFolder]: {
    input: SkillOpenFolderRequestSchema,
    output: completion,
    invalidMessage: 'Invalid skill folder request'
  },
  [IpcChannel.Skills_ImportFromDialog]: {
    input: SkillImportDialogRequestSchema,
    output: SkillImportPreviewSchema,
    invalidMessage: 'Invalid skill import request'
  },
  [IpcChannel.WindowControls_Close]: { input: empty, output: completion },
  [IpcChannel.WindowControls_IsFocused]: { input: empty, output: z.boolean() },
  [IpcChannel.WindowControls_IsFullscreen]: { input: empty, output: z.boolean() },
  [IpcChannel.WindowControls_IsMaximized]: { input: empty, output: z.boolean() },
  [IpcChannel.WindowControls_Maximize]: { input: empty, output: completion },
  [IpcChannel.WindowControls_Minimize]: { input: empty, output: completion },
  [IpcChannel.WindowControls_ToggleFullscreen]: { input: empty, output: completion },
  [IpcChannel.WindowControls_Unmaximize]: { input: empty, output: completion },
  [IpcChannel.Appearance_SetPreference]: {
    input: AppearancePreferenceSchema,
    output: ThemeStateSchema,
    invalidMessage: 'Invalid appearance preference'
  },
  [IpcChannel.Appearance_GetThemeState]: { input: empty, output: ThemeStateSchema },
  [IpcChannel.Appearance_SetThemePreferences]: {
    input: ThemePreferencesSchema,
    output: ThemeStateSchema,
    invalidMessage: 'Invalid theme preferences'
  },
  [IpcChannel.Attachments_PickCodeDocuments]: { input: empty, output: CodeDocumentPartsSchema },
  [IpcChannel.Chat_StartTurn]: {
    input: TurnStartRequestSchema,
    output: completion,
    invalidMessage: 'Invalid turn request'
  },
  [IpcChannel.Chat_SteerTurn]: {
    input: TurnSteerRequestSchema,
    output: SteeringReceiptSchema,
    invalidMessage: 'Invalid steering request'
  },
  [IpcChannel.Chat_ListSteering]: {
    input: SessionIdSchema,
    output: z.array(SteeringReceiptSchema),
    invalidMessage: 'Invalid session ID'
  },
  [IpcChannel.Chat_GetSkillCatalog]: {
    input: SkillCatalogRequestSchema,
    output: SkillCatalogSchema,
    invalidMessage: 'Invalid skill catalog request'
  },
  [IpcChannel.Chat_GetCapabilities]: {
    input: SessionIdSchema.optional(),
    output: ModelReasoningCapabilitiesSchema.nullable()
  },
  [IpcChannel.Chat_RespondToPermission]: {
    input: PermissionResponseSchema,
    output: completion,
    invalidMessage: 'Invalid tool approval response'
  },
  [IpcChannel.Chat_AbortTurn]: {
    input: TurnRequestIdSchema,
    output: completion,
    invalidMessage: 'Invalid turn request'
  },
  [IpcChannel.Sessions_Compact]: {
    input: CompactionRequestSchema,
    output: CompactionOutcomeSchema,
    invalidMessage: 'Invalid summary request'
  },
  [IpcChannel.Sessions_CancelCompact]: {
    input: CompactionRequestSchema,
    output: completion,
    invalidMessage: 'Invalid summary cancellation request'
  },
  [IpcChannel.Sessions_List]: { input: empty, output: z.array(SessionSummarySchema) },
  [IpcChannel.Sessions_Create]: {
    input: CreateSessionRequestSchema,
    output: SessionSummarySchema,
    invalidMessage: 'Invalid session request'
  },
  [IpcChannel.Sessions_Delete]: {
    input: SessionIdSchema,
    output: completion,
    invalidMessage: 'Invalid session ID'
  },
  [IpcChannel.Sessions_Load]: {
    input: SessionIdSchema,
    output: PersistedSessionSchema.extend({ followUps: FollowUpsSchema.optional() }),
    invalidMessage: 'Invalid session ID'
  },
  [IpcChannel.Sessions_FollowUps]: {
    input: FollowUpRequestSchema,
    output: FollowUpsSchema,
    invalidMessage: 'Invalid follow-up queue request'
  },
  [IpcChannel.Sessions_Rename]: {
    input: z.object({ sessionId: SessionIdSchema, title: SessionTitleSchema }),
    output: SessionSummarySchema,
    invalidMessage: 'Invalid session rename'
  },
  [IpcChannel.Sessions_SetThinkingEffort]: {
    input: z.object({ sessionId: SessionIdSchema, thinkingEffort: ThinkingSelectionSchema }),
    output: completion,
    invalidMessage: 'Invalid session thinking effort'
  },
  [IpcChannel.Sessions_SetModelEntry]: {
    input: z.object({ sessionId: SessionIdSchema, modelEntryId: ModelEntryIdSchema }),
    output: completion,
    invalidMessage: 'Invalid session model'
  },
  [IpcChannel.Sessions_SetExecutionModes]: {
    input: SetSessionExecutionModesRequestSchema,
    output: SessionSummarySchema,
    invalidMessage: 'Invalid session execution modes'
  },
  [IpcChannel.Approvals_ListGrants]: {
    input: ListApprovalGrantsRequestSchema,
    output: ApprovalGrantsListSchema,
    invalidMessage: 'Invalid approval grant query'
  },
  [IpcChannel.Approvals_RevokeGrant]: {
    input: RevokeGrantRequestSchema,
    output: RevokeGrantResultSchema,
    invalidMessage: 'Invalid approval grant revocation request'
  },
  [IpcChannel.Approvals_RevokeAllGrants]: {
    input: RevokeAllGrantsRequestSchema,
    output: RevokeAllGrantsResultSchema,
    invalidMessage: 'Invalid approval grants revocation request'
  },
  [IpcChannel.Approvals_GetContainmentStatus]: {
    input: GetContainmentStatusRequestSchema,
    output: SandboxContainmentStatusSchema,
    invalidMessage: 'Invalid containment status request'
  },
  [IpcChannel.Agents_ListRuns]: {
    input: AgentsListRunsRequestSchema,
    output: AgentsListRunsResponseSchema,
    invalidMessage: 'Invalid subagent runs query'
  },
  [IpcChannel.Agents_GetRunDetail]: {
    input: AgentsGetRunDetailRequestSchema,
    output: AgentsGetRunDetailResponseSchema,
    invalidMessage: 'Invalid subagent run detail request'
  },
  [IpcChannel.Agents_Steer]: {
    input: AgentsSteerRequestSchema,
    output: AgentsSteerResponseSchema,
    invalidMessage: 'Invalid subagent steer request'
  },
  [IpcChannel.Agents_WrapUp]: {
    input: AgentsWrapUpRequestSchema,
    output: AgentsStopResponseSchema,
    invalidMessage: 'Invalid subagent wrap-up request'
  },
  [IpcChannel.Agents_Abort]: {
    input: AgentsAbortRequestSchema,
    output: AgentsStopResponseSchema,
    invalidMessage: 'Invalid subagent abort request'
  },
  [IpcChannel.Agents_Resume]: {
    input: AgentsResumeRequestSchema,
    output: AgentsSteerResponseSchema,
    invalidMessage: 'Invalid subagent resume request'
  },
  [IpcChannel.Agents_WorktreeDiff]: {
    input: AgentsWorktreeDiffRequestSchema,
    output: AgentsWorktreeDiffResponseSchema,
    invalidMessage: 'Invalid subagent worktree diff request'
  },
  [IpcChannel.Agents_MergeWorktree]: {
    input: AgentsMergeWorktreeRequestSchema,
    output: AgentsMergeWorktreeResponseSchema,
    invalidMessage: 'Invalid subagent worktree merge request'
  },
  [IpcChannel.Agents_DiscardWorktree]: {
    input: AgentsDiscardWorktreeRequestSchema,
    output: AgentsDiscardWorktreeResponseSchema,
    invalidMessage: 'Invalid subagent worktree discard request'
  },
  [IpcChannel.Workspaces_List]: { input: empty, output: z.array(WorkspaceProjectSchema) },
  [IpcChannel.Workspaces_AddFromDialog]: {
    input: empty,
    output: WorkspaceProjectSchema.optional()
  },
  [IpcChannel.Workspaces_SetDefault]: {
    input: ProjectIdSchema,
    output: WorkspaceProjectSchema,
    invalidMessage: 'Invalid workspace project ID'
  },
  [IpcChannel.Workspaces_Rename]: {
    input: z.object({ projectId: ProjectIdSchema, name: SessionTitleSchema }),
    output: WorkspaceProjectSchema,
    invalidMessage: 'Invalid workspace project rename'
  },
  [IpcChannel.Workspaces_Reveal]: {
    input: ProjectIdSchema,
    output: completion,
    invalidMessage: 'Invalid workspace project ID'
  },
  [IpcChannel.Workspaces_Archive]: {
    input: ProjectIdSchema,
    output: completion,
    invalidMessage: 'Invalid workspace project ID'
  },
  [IpcChannel.Workspaces_ListFiles]: {
    input: WorkspaceFilesRequestSchema,
    output: WorkspaceFileTreeSchema,
    invalidMessage: 'Invalid workspace project ID'
  },
  [IpcChannel.Workspaces_ReadFilePreview]: {
    input: WorkspaceFilePreviewRequestSchema,
    output: WorkspaceFilePreviewSchema,
    invalidMessage: 'Invalid workspace file preview request'
  },
  [IpcChannel.Workspaces_GitChanges]: {
    input: ProjectIdSchema,
    output: WorkspaceGitChangesSchema,
    invalidMessage: 'Invalid workspace project ID'
  },
  [IpcChannel.Workspaces_GitFileDiff]: {
    input: WorkspaceGitFileDiffRequestSchema,
    output: WorkspaceGitFileDiffSchema,
    invalidMessage: 'Invalid workspace git diff request'
  },
  [IpcChannel.Workspaces_ListExternalApps]: {
    input: empty,
    output: WorkspaceExternalAppsSchema
  },
  [IpcChannel.Workspaces_OpenExternal]: {
    input: WorkspaceOpenExternalRequestSchema,
    output: completion,
    invalidMessage: 'Invalid external app launch request'
  },
  [IpcChannel.Terminal_List]: {
    input: ProjectIdSchema,
    output: TerminalListResponseSchema,
    invalidMessage: 'Invalid workspace project ID'
  },
  [IpcChannel.Terminal_Create]: {
    input: TerminalCreateRequestSchema,
    output: TerminalAttachResponseSchema,
    invalidMessage: 'Invalid terminal create request'
  },
  [IpcChannel.Terminal_Attach]: {
    input: TerminalSessionIdSchema,
    output: TerminalAttachResponseSchema,
    invalidMessage: 'Invalid terminal session ID'
  },
  [IpcChannel.Terminal_Write]: {
    input: TerminalWriteRequestSchema,
    output: completion,
    invalidMessage: 'Invalid terminal write request'
  },
  [IpcChannel.Terminal_Resize]: {
    input: TerminalResizeRequestSchema,
    output: completion,
    invalidMessage: 'Invalid terminal resize request'
  },
  [IpcChannel.Terminal_Kill]: {
    input: TerminalSessionIdSchema,
    output: completion,
    invalidMessage: 'Invalid terminal session ID'
  },
  [IpcChannel.Terminal_Restart]: {
    input: TerminalSessionIdSchema,
    output: TerminalAttachResponseSchema,
    invalidMessage: 'Invalid terminal session ID'
  },
  [IpcChannel.Providers_GetLibrary]: { input: empty, output: ProviderLibrarySchema },
  [IpcChannel.Providers_SaveLibrary]: {
    input: ProviderLibraryDraftSchema,
    output: ProviderLibrarySchema,
    invalidMessage: 'Invalid provider library'
  },
  [IpcChannel.Providers_DiscoverModels]: {
    input: ProviderConfigurationSchema,
    output: z.array(DiscoveredModelSchema),
    invalidMessage: 'Invalid provider configuration'
  },
  [IpcChannel.Providers_SyncModels]: {
    input: SyncModelsRequestSchema,
    output: completion,
    invalidMessage: 'Invalid provider models'
  },
  [IpcChannel.Providers_AddModel]: {
    input: AddModelRequestSchema,
    output: ModelEntrySchema,
    invalidMessage: 'Invalid provider model'
  },
  [IpcChannel.Providers_TestModel]: {
    input: TestModelRequestSchema,
    output: ProviderTestResultSchema,
    invalidMessage: 'Invalid provider model test'
  }
} satisfies Record<InvokeChannel, InvokeContractEntry> &
  Record<Exclude<IpcChannel, InvokeChannel | EventChannel | AckChannel>, never>

/** One canonical payload schema for every main->renderer push channel. */
const eventContracts = {
  [IpcChannel.Preferences_Changed]: PreferencesSchema,
  [IpcChannel.Tasks_Triggered]: TaskTriggeredEventSchema,
  [IpcChannel.Tasks_RunningChanged]: z.uuid().nullable(),
  [IpcChannel.Appearance_ThemeChanged]: ThemeStateSchema,
  [IpcChannel.Approvals_GrantsChanged]: ApprovalGrantsChangedEventSchema,
  [IpcChannel.Agents_Event]: SubagentIpcEventSchema,
  [IpcChannel.Chat_TurnEvent]: TurnStreamEventSchema,
  [IpcChannel.Sessions_TitleUpdated]: z.object({
    sessionId: SessionIdSchema,
    title: SessionTitleSchema
  }),
  [IpcChannel.Terminal_Event]: TerminalEventSchema,
  [IpcChannel.WindowControls_FocusChanged]: z.boolean(),
  [IpcChannel.WindowControls_FullscreenChanged]: z.boolean(),
  [IpcChannel.WindowControls_MaximizedChanged]: z.boolean()
} satisfies Record<EventChannel, z.ZodType> &
  Record<EventChannel & (InvokeChannel | AckChannel), never>

type IpcInput<C extends InvokeChannel> = z.output<(typeof invokeContracts)[C]['input']>
type IpcOutput<C extends InvokeChannel> = z.output<(typeof invokeContracts)[C]['output']>
type IpcArgs<C extends InvokeChannel> =
  IpcInput<C> extends undefined
    ? []
    : undefined extends IpcInput<C>
      ? [input?: IpcInput<C>]
      : [input: IpcInput<C>]
type IpcMethod<C extends InvokeChannel> = (...args: IpcArgs<C>) => Promise<IpcOutput<C>>

type IpcEventPayload<C extends EventChannel> = z.output<(typeof eventContracts)[C]>
type IpcEventMethod<C extends EventChannel> = (
  listener: (payload: IpcEventPayload<C>) => void
) => () => void
type IpcAckEventMethod = (listener: () => Promise<void>) => () => void

type InvokeDomainApi<D extends keyof InvokeManifest> = {
  [M in keyof InvokeManifest[D]]: InvokeManifest[D][M] extends InvokeChannel
    ? IpcMethod<InvokeManifest[D][M]>
    : never
}
type EventDomainApi<D extends keyof EventManifest> = {
  [M in keyof EventManifest[D]]: EventManifest[D][M] extends EventChannel
    ? IpcEventMethod<EventManifest[D][M]>
    : never
}
type AckDomainApi<D extends keyof AckManifest> = {
  [M in keyof AckManifest[D]]: IpcAckEventMethod
}

type AgentsAPI = InvokeDomainApi<'agents'> & EventDomainApi<'agents'>
type AppearanceAPI = InvokeDomainApi<'appearance'> & EventDomainApi<'appearance'>
type ApprovalsAPI = InvokeDomainApi<'approvals'> & EventDomainApi<'approvals'>
type AttachmentsAPI = InvokeDomainApi<'attachments'>
type ChatAPI = InvokeDomainApi<'chat'> & EventDomainApi<'chat'>
type McpAPI = InvokeDomainApi<'mcp'>
type ProvidersAPI = InvokeDomainApi<'providers'>
type SessionsAPI = InvokeDomainApi<'sessions'> & EventDomainApi<'sessions'>
type SkillsAPI = InvokeDomainApi<'skills'>
type TerminalAPI = InvokeDomainApi<'terminal'> & EventDomainApi<'terminal'>
type WindowControlsAPI = {
  readonly platform: 'darwin' | 'win32' | 'linux'
} & InvokeDomainApi<'windowControls'> &
  EventDomainApi<'windowControls'> &
  AckDomainApi<'windowControls'>
type WorkspacesAPI = InvokeDomainApi<'workspaces'>

type PreferencesAPI = InvokeDomainApi<'preferences'> & EventDomainApi<'preferences'>
type TasksAPI = InvokeDomainApi<'tasks'> & EventDomainApi<'tasks'>

type DesktopApi = {
  secrets: InvokeDomainApi<'secrets'>
  memory: InvokeDomainApi<'memory'>
  systemSettings: InvokeDomainApi<'systemSettings'>
  preferences: PreferencesAPI
  tasks: TasksAPI
  appearance: AppearanceAPI
  approvals: ApprovalsAPI
  agents: AgentsAPI
  attachments: AttachmentsAPI
  chat: ChatAPI
  mcp: McpAPI
  providers: ProvidersAPI
  sessions: SessionsAPI
  skills: SkillsAPI
  terminal: TerminalAPI
  windowControls: WindowControlsAPI
  workspaces: WorkspacesAPI
}

// Preserve channel correlation when indexing a heterogeneous schema map.
type IpcContracts = {
  [C in InvokeChannel]: {
    input: z.ZodType<IpcInput<C>>
    output: z.ZodType<IpcOutput<C>>
    invalidMessage?: string
  }
}
const ipcContracts: IpcContracts = invokeContracts

type IpcEventContracts = {
  [C in EventChannel]: z.ZodType<IpcEventPayload<C>>
}
const ipcEventContracts: IpcEventContracts = eventContracts

function inputSchema<C extends InvokeChannel>(channel: C): z.ZodType<IpcInput<C>> {
  return ipcContracts[channel].input
}

function outputSchema<C extends InvokeChannel>(channel: C): z.ZodType<IpcOutput<C>> {
  return ipcContracts[channel].output
}

function invalidMessageFor<C extends InvokeChannel>(channel: C): string | undefined {
  return ipcContracts[channel].invalidMessage
}

function eventSchema<C extends EventChannel>(channel: C): z.ZodType<IpcEventPayload<C>> {
  return ipcEventContracts[channel]
}

export {
  type AckChannel,
  type AgentsAPI,
  type AppearanceAPI,
  type ApprovalsAPI,
  type AttachmentsAPI,
  type ChatAPI,
  type DesktopApi,
  type EventChannel,
  eventContracts,
  eventSchema,
  type InvokeChannel,
  type IpcAckEventMethod,
  type IpcArgs,
  type IpcEventMethod,
  type IpcEventPayload,
  type IpcInput,
  type IpcMethod,
  type IpcOutput,
  inputSchema,
  invalidMessageFor,
  invokeContracts,
  type McpAPI,
  outputSchema,
  type PreferencesAPI,
  type ProvidersAPI,
  type SessionsAPI,
  type SkillsAPI,
  type TasksAPI,
  type TerminalAPI,
  type WindowControlsAPI,
  type WorkspacesAPI
}
