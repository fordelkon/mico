import * as React from 'react'

import { usePreferences } from '../use-preferences'
import type { Conversation } from '@renderer/types/chat'
import type {
  ModelReasoningCapabilities,
  ThinkingSelection,
  PermissionMode
} from '@mico/coding-agent/contracts'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'

import type { ChatSessionActions, ChatSessionView } from './use-chat-sessions'
import type { ConversationTranscriptSource } from './conversation-transcript'

type ActiveChatSession = {
  conversationId: string
  transcript: ConversationTranscriptSource
  project: WorkspaceProject | null
}

// Only an untouched draft follows changes to the default permission mode.
type SessionSelection =
  | { activeSession: null; permissionMode?: PermissionMode }
  | { activeSession: ActiveChatSession; permissionMode: PermissionMode }

function selectSession(session: ChatSessionView): SessionSelection {
  return {
    activeSession: {
      conversationId: session.conversation.id,
      transcript: session.transcript,
      project: session.project
    },
    permissionMode: session.requestConfig.permissionMode
  }
}

/** The active conversation and every selection knob that rides on it. */
type ChatActiveSessionSlice = {
  /** The conversation record of the active session, looked up from the workspace list. */
  activeConversation: Conversation | null
  activeSession: ActiveChatSession | null
  transcript: ConversationTranscriptSource | null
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
  projects: WorkspaceProject[],
  selectedProjectId: string | null
): WorkspaceProject | null {
  return selectedProjectId
    ? (projects.find(({ id }) => id === selectedProjectId) ?? null)
    : (projects.find(({ isDefault }) => isDefault) ?? null)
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

function useActiveSession(options: {
  sessions: ChatSessionActions
  addConversation: (conversation: Conversation) => void
}): Omit<ChatActiveSessionSlice, 'activeConversation'> & {
  createNewSession: () => Promise<Conversation>
  reloadIfActive: (conversationId: string) => void
  closeSessionIfActive: (conversationId: string) => void
} {
  const { createSession, getSession, refreshRecoveryIfStale, setRequestConfig } = options.sessions
  const { addConversation } = options
  const { value: desktopPrefs, patch: patchDesktop } = usePreferences('desktop')
  const { value: agentPrefs } = usePreferences('agents')
  const thinkingDepth = desktopPrefs?.defaultThinkingDepth ?? 'last'
  const lastThinkingEffort = desktopPrefs?.lastThinkingEffort ?? 'default'
  const defaultPermissionMode = agentPrefs?.defaultPermissionMode ?? 'default'
  const initialDepth = thinkingDepth === 'last' ? lastThinkingEffort : thinkingDepth
  const thinkingEffortRef = React.useRef<ThinkingSelection>(initialDepth)
  const draftDepthOverridden = React.useRef(false)
  const activationRef = React.useRef<{ revision: number; conversationId: string | null }>({
    revision: 0,
    conversationId: null
  })
  const capabilitiesRevisionRef = React.useRef(0)
  const capabilitiesByModelRef = React.useRef(new Map<string, ModelReasoningCapabilities | null>())
  const selectedModelEntryIdRef = React.useRef<string | null>(null)
  const modelUpdatesRef = React.useRef(new Map<string, number>())
  const [selection, setSelection] = React.useState<SessionSelection>({ activeSession: null })
  const { activeSession, permissionMode = defaultPermissionMode } = selection
  const [reasoningCapabilities, setReasoningCapabilities] =
    React.useState<ModelReasoningCapabilities | null>(null)
  const [thinkingEffort, setThinkingEffortState] = React.useState<ThinkingSelection>(initialDepth)
  const [selectedModelOverride, setSelectedModelEntryId] = React.useState<string | null>(null)
  const [activationError, setActivationError] = React.useState<string | null>(null)
  const [selectedProjectId, setSelectedProjectId] = React.useState<string | null>(null)
  const [projects, setProjects] = React.useState<WorkspaceProject[]>([])
  const projectsRef = React.useRef<WorkspaceProject[]>([])
  const [composerFocusKey, setComposerFocusKey] = React.useState(1)

  React.useEffect(() => {
    projectsRef.current = projects
  }, [projects])

  const applySelectedModel = React.useCallback((nextModelEntryId: string | null): void => {
    const previousModelEntryId = selectedModelEntryIdRef.current
    selectedModelEntryIdRef.current = nextModelEntryId
    setSelectedModelEntryId(nextModelEntryId)
    if (nextModelEntryId === previousModelEntryId) return
    const cached = capabilitiesByModelRef.current.get(modelCacheKey(nextModelEntryId))
    if (cached !== undefined) {
      setReasoningCapabilities((current) =>
        areCapabilitiesEqual(current, cached) ? current : cached
      )
    }
  }, [])

  const focusComposer = React.useCallback((): void => {
    // A new token requests focus without coupling the workspace to the textarea ref.
    setComposerFocusKey((key) => key + 1)
  }, [])

  const refreshProjects = React.useCallback(async (): Promise<void> => {
    const loadedProjects = await window.api.workspaces.list()
    setProjects(loadedProjects)
  }, [])

  React.useEffect(() => {
    void window.api.workspaces.list().then(setProjects, () => undefined)
  }, [])

  const setSessionModelEntry = React.useCallback(
    async (modelEntryId: string): Promise<void> => {
      if (!activeSession) return
      const targetConversationId = activeSession.conversationId
      const activation = activationRef.current
      const revision = (modelUpdatesRef.current.get(targetConversationId) ?? 0) + 1
      modelUpdatesRef.current.set(targetConversationId, revision)
      await window.api.sessions.setModelEntry({
        sessionId: targetConversationId,
        modelEntryId
      })
      if (modelUpdatesRef.current.get(targetConversationId) !== revision) return
      setRequestConfig(targetConversationId, { modelEntryId })
      if (activationRef.current === activation) applySelectedModel(modelEntryId)
    },
    [activeSession, applySelectedModel, setRequestConfig]
  )

  const setPermissionMode = React.useCallback(
    (mode: PermissionMode): void => {
      setSelection((current) => ({ ...current, permissionMode: mode }))
      if (activeSession) setRequestConfig(activeSession.conversationId, { permissionMode: mode })
    },
    [activeSession, setRequestConfig]
  )

  const conversationId = activeSession?.conversationId
  // Admission may pin a model after the draft has already become an active conversation.
  const pinnedModel = conversationId ? getSession(conversationId)?.requestConfig.modelEntryId : null
  const selectedModelEntryId = pinnedModel ?? selectedModelOverride
  const draftDepth = conversationId
    ? undefined
    : thinkingDepth === 'last'
      ? lastThinkingEffort
      : thinkingDepth
  const loadCapabilities = React.useCallback(
    async (adjustSelection: boolean): Promise<void> => {
      const activation = activationRef.current
      if (activation.conversationId !== (conversationId ?? null)) return
      const modelKey = modelCacheKey(
        conversationId
          ? (getSession(conversationId)?.requestConfig.modelEntryId ??
              selectedModelEntryIdRef.current)
          : null
      )
      const revision = ++capabilitiesRevisionRef.current
      try {
        const capabilities = await window.api.chat.getCapabilities(conversationId)
        if (capabilitiesRevisionRef.current !== revision || activationRef.current !== activation)
          return
        capabilitiesByModelRef.current.set(modelKey, capabilities)
        setReasoningCapabilities((current) =>
          areCapabilitiesEqual(current, capabilities) ? current : capabilities
        )
        if (!adjustSelection) return
        const current =
          draftDepth && !draftDepthOverridden.current ? draftDepth : thinkingEffortRef.current
        const next = capabilities
          ? current === 'default' || !capabilities.selectableEfforts.includes(current)
            ? capabilities.defaultEffort
            : current
          : 'none'
        thinkingEffortRef.current = next
        setThinkingEffortState(next)
        if (conversationId) setRequestConfig(conversationId, { thinkingEffort: next })
      } catch (cause) {
        if (
          capabilitiesRevisionRef.current === revision &&
          activationRef.current === activation &&
          !capabilitiesByModelRef.current.has(modelKey)
        )
          setReasoningCapabilities(null)
        throw cause
      }
    },
    [conversationId, draftDepth, getSession, setRequestConfig]
  )

  const refreshCapabilities = React.useCallback(
    (): Promise<void> => loadCapabilities(true),
    [loadCapabilities]
  )

  React.useEffect(() => {
    draftDepthOverridden.current = false
    void loadCapabilities(!conversationId).catch(() => undefined)
    return () => {
      capabilitiesRevisionRef.current += 1
    }
  }, [conversationId, selectedModelEntryId, loadCapabilities])

  React.useEffect(
    () => () => {
      activationRef.current = { revision: activationRef.current.revision + 1, conversationId: null }
    },
    []
  )

  const setThinkingEffort = React.useCallback(
    (next: ThinkingSelection): void => {
      const previous = thinkingEffortRef.current
      if (!activeSession) draftDepthOverridden.current = true
      thinkingEffortRef.current = next
      setThinkingEffortState(next)
      if (activeSession) {
        const id = activeSession.conversationId
        setActivationError(null)
        setRequestConfig(id, { thinkingEffort: next })
        void window.api.sessions
          .setThinkingEffort({ sessionId: id, thinkingEffort: next })
          .catch(() => {
            const current = getSession(id)
            if (
              current?.transcript !== activeSession.transcript ||
              current.requestConfig.thinkingEffort !== next
            )
              return
            setRequestConfig(id, { thinkingEffort: previous })
            if (activationRef.current.conversationId !== id) return
            thinkingEffortRef.current = previous
            setThinkingEffortState(previous)
            setActivationError(
              'Could not save the thinking effort. Check the selected model and try again.'
            )
          })
      } else {
        void patchDesktop({ lastThinkingEffort: next })
      }
    },
    [activeSession, getSession, patchDesktop, setRequestConfig]
  )

  const addProjectToNewChat = React.useCallback(async (): Promise<void> => {
    if (activeSession) return
    const project = await window.api.workspaces.addFromDialog()
    if (!project) return
    setSelectedProjectId(project.id)
    setProjects((current) => {
      const previous = current.find(({ id }) => id === project.id)
      return previous
        ? current.map((candidate) => (candidate.id === project.id ? project : candidate))
        : [...current, project]
    })
  }, [activeSession])

  const selectProjectForNewChat = React.useCallback(
    (project: WorkspaceProject): void => {
      if (!activeSession) setSelectedProjectId(project.id)
    },
    [activeSession]
  )

  const startNewChat = React.useCallback(
    (project?: WorkspaceProject): void => {
      draftDepthOverridden.current = false
      if (thinkingDepth !== 'last') {
        thinkingEffortRef.current = thinkingDepth
        setThinkingEffortState(thinkingDepth)
      }
      activationRef.current = { revision: activationRef.current.revision + 1, conversationId: null }
      if (!activeSession) void refreshCapabilities().catch(() => undefined)
      setActivationError(null)
      applySelectedModel(null)
      setSelection({ activeSession: null })
      // A project navigation binds its workspace to the empty draft; the plain
      // new-chat action falls back to the default workspace on first send.
      setSelectedProjectId(project ? project.id : null)
      focusComposer()
    },
    [activeSession, applySelectedModel, focusComposer, refreshCapabilities, thinkingDepth]
  )

  const selectConversation = React.useCallback(
    (
      conversationId: string,
      { focusComposer: focus = true }: { focusComposer?: boolean } = {}
    ): void => {
      const activation = { revision: activationRef.current.revision + 1, conversationId }
      activationRef.current = activation
      setActivationError(null)
      const existing = getSession(conversationId)
      if (existing) {
        refreshRecoveryIfStale(conversationId)
        applySelectedModel(existing.requestConfig.modelEntryId)
        setSelection(selectSession(existing))
        thinkingEffortRef.current = existing.requestConfig.thinkingEffort ?? 'default'
        setThinkingEffortState(thinkingEffortRef.current)
        if (focus) focusComposer()
        return
      }

      void window.api.sessions
        .load(conversationId)
        .then(async (persisted) => {
          if (activationRef.current !== activation) return
          let loadedProjects: WorkspaceProject[] | null
          try {
            loadedProjects = await window.api.workspaces.list()
          } catch {
            loadedProjects = null
          }
          if (activationRef.current !== activation) return
          if (loadedProjects) {
            const nextProjects = loadedProjects
            setProjects((current) =>
              current.length === 0 && nextProjects.length === 0 ? current : nextProjects
            )
          }
          const availableProjects = loadedProjects ?? projectsRef.current
          const project = persisted.projectId
            ? (availableProjects.find(({ id }) => id === persisted.projectId) ??
              (persisted.cwd
                ? {
                    id: persisted.projectId,
                    name: persisted.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Workspace',
                    rootPath: persisted.cwd,
                    isDefault: false,
                    available: false
                  }
                : null))
            : null
          const { id, title, projectId, cwd, lastActivityAt, branchId } = persisted
          const summary = {
            id,
            title,
            projectId,
            cwd,
            lastActivityAt,
            branchId,
            branchName: persisted.branchName
          }
          addConversation(summary)
          const instance = createSession(
            summary,
            persisted.messages,
            {
              modelEntryId: persisted.defaultProfile?.modelEntryId ?? null,
              thinkingEffort: persisted.defaultProfile?.thinkingEffort ?? null,
              permissionMode: 'default'
            },
            project,
            persisted.recovery,
            persisted.followUps,
            persisted.steering
          )
          setSelection(selectSession(instance))
          applySelectedModel(instance.requestConfig.modelEntryId)
          thinkingEffortRef.current = instance.requestConfig.thinkingEffort ?? 'default'
          setThinkingEffortState(thinkingEffortRef.current)
          if (focus) focusComposer()
        })
        .catch(() => {
          if (activationRef.current === activation)
            setActivationError('Could not open this conversation. Select it again to retry.')
        })
    },
    [
      addConversation,
      applySelectedModel,
      createSession,
      focusComposer,
      getSession,
      refreshRecoveryIfStale
    ]
  )

  const reloadIfActive = React.useCallback(
    (id: string): void => {
      if (activationRef.current.conversationId === id)
        selectConversation(id, { focusComposer: false })
    },
    [selectConversation]
  )

  const createNewSession = React.useCallback(async (): Promise<Conversation> => {
    const activation = activationRef.current
    const project = resolvePendingProject(projects, selectedProjectId)
    if ((selectedProjectId && !project) || project?.available === false) {
      throw new Error(
        'The selected workspace is unavailable. Choose another workspace or restore the folder.'
      )
    }
    const thinkingEffort = thinkingEffortRef.current
    const summary = await window.api.sessions.create(
      project ? { title: 'New chat', projectId: project.id } : { title: 'New chat' }
    )
    const conversation = {
      id: summary.id,
      title: summary.title,
      projectId: summary.projectId,
      cwd: summary.cwd,
      lastActivityAt: summary.lastActivityAt
    }
    const instance = createSession(
      conversation,
      [],
      {
        modelEntryId: summary.defaultProfile?.modelEntryId ?? null,
        thinkingEffort,
        permissionMode
      },
      project
    )
    if (activationRef.current !== activation) return conversation
    activationRef.current = { revision: activation.revision + 1, conversationId: conversation.id }
    setActivationError(null)
    applySelectedModel(instance.requestConfig.modelEntryId)
    setSelection(selectSession(instance))
    setSelectedProjectId(null)
    return conversation
  }, [applySelectedModel, createSession, permissionMode, projects, selectedProjectId])

  const closeSessionIfActive = React.useCallback(
    (conversationId: string): void => {
      if (activationRef.current.conversationId === conversationId) {
        activationRef.current = {
          revision: activationRef.current.revision + 1,
          conversationId: null
        }
        applySelectedModel(null)
      }
      setSelection((current) =>
        current.activeSession?.conversationId === conversationId ? { activeSession: null } : current
      )
    },
    [applySelectedModel]
  )

  const pendingProject = React.useMemo(
    () => resolvePendingProject(projects, selectedProjectId),
    [projects, selectedProjectId]
  )
  const activeProject = React.useMemo(() => {
    if (!activeSession) return pendingProject
    const boundProject = activeSession.project
    if (!boundProject) return null
    const registeredProject = projects.find(({ id }) => id === boundProject.id)
    // Display current catalog metadata without changing the conversation's bound folder.
    return registeredProject
      ? { ...boundProject, name: registeredProject.name, isDefault: registeredProject.isDefault }
      : boundProject
  }, [activeSession, pendingProject, projects])

  return React.useMemo(
    () => ({
      activeSession,
      transcript: activeSession?.transcript ?? null,
      permissionMode,
      setPermissionMode,
      thinkingEffort,
      setThinkingEffort,
      reasoningCapabilities,
      refreshCapabilities,
      activationError,
      selectedModelEntryId,
      setSessionModelEntry,
      projects,
      pendingProject,
      activeProject,
      composerFocusKey,
      refreshProjects,
      addProjectToNewChat,
      selectProjectForNewChat,
      startNewChat,
      selectConversation,
      reloadIfActive,
      createNewSession,
      closeSessionIfActive
    }),
    [
      activeSession,
      permissionMode,
      setPermissionMode,
      thinkingEffort,
      setThinkingEffort,
      reasoningCapabilities,
      refreshCapabilities,
      activationError,
      selectedModelEntryId,
      setSessionModelEntry,
      projects,
      pendingProject,
      activeProject,
      composerFocusKey,
      refreshProjects,
      addProjectToNewChat,
      selectProjectForNewChat,
      startNewChat,
      selectConversation,
      reloadIfActive,
      createNewSession,
      closeSessionIfActive
    ]
  )
}

export { useActiveSession, type ActiveChatSession, type ChatActiveSessionSlice }
