import type {
  ApprovalMode,
  ModelReasoningCapabilities,
  PermissionMode,
  SandboxMode,
  SessionExecutionModes,
  ThinkingSelection
} from '@mico/protocol'
import type { Conversation } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { ConversationTranscriptSource } from './conversation-transcript'
import type { ChatSessionView } from './use-chat-sessions'

type ActiveChatSession = {
  conversationId: string
  transcript: ConversationTranscriptSource
  project: WorkspaceProject | null
}

// Only an untouched draft follows changes to the default execution modes.
type SessionSelection =
  | { activeSession: null; sandboxMode?: SandboxMode; approvalMode?: ApprovalMode }
  | { activeSession: ActiveChatSession; sandboxMode: SandboxMode; approvalMode: ApprovalMode }

function selectSession(session: ChatSessionView): SessionSelection {
  return {
    activeSession: {
      conversationId: session.conversation.id,
      transcript: session.transcript,
      project: session.project
    },
    sandboxMode: session.requestConfig.sandboxMode,
    approvalMode: session.requestConfig.approvalMode
  }
}

/** The active conversation and every selection knob that rides on it. */
type ChatActiveSessionSlice = {
  /** The conversation record of the active session, looked up from the workspace list. */
  activeConversation: Conversation | null
  activeSession: ActiveChatSession | null
  transcript: ConversationTranscriptSource | null
  sandboxMode: SandboxMode
  approvalMode: ApprovalMode
  setExecutionModes: (patch: Partial<SessionExecutionModes>) => void
  permissionMode: PermissionMode
  setPermissionMode: (mode: PermissionMode) => void
  thinkingEffort: ThinkingSelection
  setThinkingEffort: (thinkingEffort: ThinkingSelection) => void
  reasoningCapabilities: ModelReasoningCapabilities | null
  refreshCapabilities: () => Promise<void>
  activationError: string | null
  selectedModelEntryId: string | null
  setSessionModelEntry: (modelEntryId: string) => Promise<void>
  projects: WorkspaceProject[]
  pendingProject: WorkspaceProject | null
  activeProject: WorkspaceProject | null
  composerFocusKey: number
  refreshProjects: () => Promise<void>
  addProjectToNewChat: () => Promise<void>
  selectProjectForNewChat: (project: WorkspaceProject) => void
  /** Leaves any active session behind and starts an empty draft, optionally bound to a project. */
  startNewChat: (project?: WorkspaceProject) => void
  selectConversation: (conversationId: string, options?: { focusComposer?: boolean }) => void
}

function resolvePendingProject(
  projects: readonly WorkspaceProject[],
  selectedProjectId: string | null
): WorkspaceProject | null {
  return selectedProjectId
    ? (projects.find(({ id }) => id === selectedProjectId) ?? null)
    : (projects.find(({ isDefault }) => isDefault) ?? null)
}

function resolvePersistedProject(
  availableProjects: readonly WorkspaceProject[],
  projectId: string | null | undefined,
  cwd: string | null | undefined
): WorkspaceProject | null {
  if (!projectId) return null
  return (
    availableProjects.find(({ id }) => id === projectId) ??
    (cwd
      ? {
          id: projectId,
          name: cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Workspace',
          rootPath: cwd,
          isDefault: false,
          available: false
        }
      : null)
  )
}

function modelCacheKey(modelEntryId: string | null): string {
  return modelEntryId ?? '__default__'
}

function areCapabilitiesEqual(
  left: ModelReasoningCapabilities | null,
  right: ModelReasoningCapabilities | null
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  if (
    left.availability !== right.availability ||
    left.defaultEffort !== right.defaultEffort ||
    left.selectableEfforts.length !== right.selectableEfforts.length
  )
    return false
  return left.selectableEfforts.every((effort, index) => effort === right.selectableEfforts[index])
}

export {
  type ActiveChatSession,
  areCapabilitiesEqual,
  type ChatActiveSessionSlice,
  modelCacheKey,
  resolvePendingProject,
  resolvePersistedProject,
  selectSession,
  type SessionSelection
}
