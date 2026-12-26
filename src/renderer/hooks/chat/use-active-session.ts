import {
  type ApprovalMode,
  type ModelReasoningCapabilities,
  type PermissionMode,
  type SandboxMode,
  type SessionExecutionModes,
  type ThinkingSelection,
  toLegacyPermissionMode
} from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import {
  clearSessionModes,
  getSessionModes,
  hydrateSessionModes,
  refreshWorkspaces,
  setWorkspaceCatalog,
  updateSessionModes,
  useSessionModes,
  useWorkspaceCatalog
} from '@renderer/stores'
import type { Conversation } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'
import { usePreferences } from '../use-preferences'
import {
  type ActiveChatSession,
  areCapabilitiesEqual,
  type ChatActiveSessionSlice,
  modelCacheKey,
  resolvePendingProject,
  resolvePersistedProject,
  type SessionSelection,
  selectSession
} from './active-session-helpers'
import type { ChatSessionActions } from './use-chat-sessions'

function useActiveSession(options: {
  sessions: ChatSessionActions
  addConversation: (conversation: Conversation) => void
}): Omit<ChatActiveSessionSlice, 'activeConversation'> & {
  createNewSession: () => Promise<Conversation>
  isLoadingProjects: boolean
  reloadIfActive: (conversationId: string) => void
  closeSessionIfActive: (conversationId: string) => void
} {
  const { createSession, getSession, refreshRecoveryIfStale, setRequestConfig } = options.sessions
  const { addConversation } = options
  const { value: desktopPrefs, patch: patchDesktop } = usePreferences('desktop')
  const { value: agentPrefs } = usePreferences('agents')
  const workspaceCatalog = useWorkspaceCatalog()
  const projects = React.useMemo(() => [...workspaceCatalog.projects], [workspaceCatalog.projects])
  const isLoadingProjects = workspaceCatalog.isLoading
  const thinkingDepth = desktopPrefs?.defaultThinkingDepth ?? 'last'
  const lastThinkingEffort = desktopPrefs?.lastThinkingEffort ?? 'default'
  const defaultSandboxMode: SandboxMode = agentPrefs?.defaultSandboxMode ?? 'workspace-write'
  const defaultApprovalMode: ApprovalMode =
    agentPrefs?.defaultApprovalMode && agentPrefs.defaultApprovalMode !== 'ask'
      ? agentPrefs.defaultApprovalMode
      : agentPrefs?.defaultPermissionMode === 'acceptEdits'
        ? 'accept-edits'
        : (agentPrefs?.defaultApprovalMode ?? 'ask')
  const defaultModesRef = React.useRef<SessionExecutionModes>({
    sandboxMode: defaultSandboxMode,
    approvalMode: defaultApprovalMode
  })
  React.useEffect(() => {
    defaultModesRef.current = {
      sandboxMode: defaultSandboxMode,
      approvalMode: defaultApprovalMode
    }
  }, [defaultApprovalMode, defaultSandboxMode])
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
  const { activeSession } = selection
  const activeConversationId = activeSession?.conversationId ?? null
  const activeFallbackModes = React.useMemo<SessionExecutionModes>(
    () => ({
      sandboxMode: selection.sandboxMode ?? defaultSandboxMode,
      approvalMode: selection.approvalMode ?? defaultApprovalMode
    }),
    [defaultApprovalMode, defaultSandboxMode, selection.approvalMode, selection.sandboxMode]
  )
  const storedSessionModes = useSessionModes(activeConversationId, activeFallbackModes)
  const sandboxMode = activeConversationId
    ? storedSessionModes.sandboxMode
    : (selection.sandboxMode ?? defaultSandboxMode)
  const approvalMode = activeConversationId
    ? storedSessionModes.approvalMode
    : (selection.approvalMode ?? defaultApprovalMode)
  const permissionMode = toLegacyPermissionMode({ sandboxMode, approvalMode })
  const [reasoningCapabilities, setReasoningCapabilities] =
    React.useState<ModelReasoningCapabilities | null>(null)
  const [thinkingEffort, setThinkingEffortState] = React.useState<ThinkingSelection>(initialDepth)
  const [selectedModelOverride, setSelectedModelEntryId] = React.useState<string | null>(null)
  const [activationError, setActivationError] = React.useState<string | null>(null)
  const [selectedProjectId, setSelectedProjectId] = React.useState<string | null>(null)
  const projectsRef = React.useRef<readonly WorkspaceProject[]>(projects)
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
    await refreshWorkspaces()
  }, [])

  const setSessionModelEntry = React.useCallback(
    async (modelEntryId: string): Promise<void> => {
      if (!activeSession) return
      const targetConversationId = activeSession.conversationId
      const activation = activationRef.current
      const revision = (modelUpdatesRef.current.get(targetConversationId) ?? 0) + 1
      modelUpdatesRef.current.set(targetConversationId, revision)
      await desktopApi.sessions.setModelEntry({
        sessionId: targetConversationId,
        modelEntryId
      })
      if (modelUpdatesRef.current.get(targetConversationId) !== revision) return
      setRequestConfig(targetConversationId, { modelEntryId })
      if (activationRef.current === activation) applySelectedModel(modelEntryId)
    },
    [activeSession, applySelectedModel, setRequestConfig]
  )

  const setExecutionModes = React.useCallback(
    (patch: Partial<SessionExecutionModes>): void => {
      if (patch.sandboxMode === undefined && patch.approvalMode === undefined) return
      if (!activeSession) {
        setSelection((current) => {
          if (current.activeSession !== null) return current
          const next: SessionSelection = { ...current }
          if (patch.sandboxMode !== undefined) next.sandboxMode = patch.sandboxMode
          if (patch.approvalMode !== undefined) next.approvalMode = patch.approvalMode
          return next
        })
        return
      }

      const id = activeSession.conversationId
      const currentFallback: SessionExecutionModes = { sandboxMode, approvalMode }
      const optimisticModes: SessionExecutionModes = {
        sandboxMode: patch.sandboxMode ?? sandboxMode,
        approvalMode: patch.approvalMode ?? approvalMode
      }
      setActivationError(null)
      setRequestConfig(id, optimisticModes)
      setSelection((current) =>
        current.activeSession?.conversationId === id ? { ...current, ...optimisticModes } : current
      )
      void updateSessionModes(id, patch, currentFallback)
        .then((summary) => {
          const reconciled: SessionExecutionModes = {
            sandboxMode: summary.sandboxMode ?? optimisticModes.sandboxMode,
            approvalMode: summary.approvalMode ?? optimisticModes.approvalMode
          }
          setRequestConfig(id, reconciled)
          setSelection((current) =>
            current.activeSession?.conversationId === id ? { ...current, ...reconciled } : current
          )
        })
        .catch(() => {
          const reverted = getSessionModes(id, currentFallback)
          setRequestConfig(id, reverted)
          setSelection((current) =>
            current.activeSession?.conversationId === id ? { ...current, ...reverted } : current
          )
          if (activationRef.current.conversationId === id) {
            setActivationError('Could not save the execution modes. Try changing the mode again.')
          }
        })
    },
    [activeSession, approvalMode, sandboxMode, setRequestConfig]
  )

  const setPermissionMode = React.useCallback(
    (mode: PermissionMode): void => {
      setExecutionModes({
        approvalMode: mode === 'acceptEdits' ? 'accept-edits' : 'ask'
      })
    },
    [setExecutionModes]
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
        const capabilities = await desktopApi.chat.getCapabilities(conversationId)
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
        void desktopApi.sessions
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
    const project = await desktopApi.workspaces.addFromDialog()
    if (!project) return
    setSelectedProjectId(project.id)
    const current = projectsRef.current
    const previous = current.find(({ id }) => id === project.id)
    setWorkspaceCatalog(
      previous
        ? current.map((candidate) => (candidate.id === project.id ? project : candidate))
        : [...current, project]
    )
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
      targetConversationId: string,
      { focusComposer: focus = true }: { focusComposer?: boolean } = {}
    ): void => {
      const activation = {
        revision: activationRef.current.revision + 1,
        conversationId: targetConversationId
      }
      activationRef.current = activation
      setActivationError(null)
      const existing = getSession(targetConversationId)
      if (existing) {
        refreshRecoveryIfStale(targetConversationId)
        applySelectedModel(existing.requestConfig.modelEntryId)
        const liveModes = getSessionModes(targetConversationId, {
          sandboxMode: existing.requestConfig.sandboxMode,
          approvalMode: existing.requestConfig.approvalMode
        })
        setSelection({
          ...selectSession(existing),
          sandboxMode: liveModes.sandboxMode,
          approvalMode: liveModes.approvalMode
        })
        thinkingEffortRef.current = existing.requestConfig.thinkingEffort ?? 'default'
        setThinkingEffortState(thinkingEffortRef.current)
        if (focus) focusComposer()
        return
      }

      void desktopApi.sessions
        .load(targetConversationId)
        .then(async (persisted) => {
          if (activationRef.current !== activation) return
          const availableProjects = await refreshWorkspaces()
          if (activationRef.current !== activation) return
          const project = resolvePersistedProject(
            availableProjects.length > 0 ? availableProjects : projectsRef.current,
            persisted.projectId,
            persisted.cwd
          )
          const { id, title, projectId, cwd, lastActivityAt, branchId } = persisted
          const defaults = defaultModesRef.current
          const loadedModes: SessionExecutionModes = {
            sandboxMode: persisted.sandboxMode ?? defaults.sandboxMode,
            approvalMode: persisted.approvalMode ?? defaults.approvalMode
          }
          hydrateSessionModes(id, loadedModes)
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
              sandboxMode: loadedModes.sandboxMode,
              approvalMode: loadedModes.approvalMode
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
    const effort = thinkingEffortRef.current
    const summary = await desktopApi.sessions.create(
      project
        ? { title: 'New chat', projectId: project.id, sandboxMode, approvalMode }
        : { title: 'New chat', sandboxMode, approvalMode }
    )
    const createdModes: SessionExecutionModes = {
      sandboxMode: summary.sandboxMode ?? sandboxMode,
      approvalMode: summary.approvalMode ?? approvalMode
    }
    hydrateSessionModes(summary.id, createdModes)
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
        thinkingEffort: effort,
        sandboxMode: createdModes.sandboxMode,
        approvalMode: createdModes.approvalMode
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
  }, [applySelectedModel, approvalMode, createSession, projects, sandboxMode, selectedProjectId])

  const closeSessionIfActive = React.useCallback(
    (targetConversationId: string): void => {
      clearSessionModes(targetConversationId)
      if (activationRef.current.conversationId === targetConversationId) {
        activationRef.current = {
          revision: activationRef.current.revision + 1,
          conversationId: null
        }
        applySelectedModel(null)
      }
      setSelection((current) =>
        current.activeSession?.conversationId === targetConversationId
          ? { activeSession: null }
          : current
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
      sandboxMode,
      approvalMode,
      setExecutionModes,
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
      isLoadingProjects,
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
      sandboxMode,
      approvalMode,
      setExecutionModes,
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
      isLoadingProjects,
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

export { type ActiveChatSession, type ChatActiveSessionSlice, useActiveSession }
