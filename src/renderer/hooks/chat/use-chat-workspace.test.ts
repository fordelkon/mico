import type { ModelReasoningCapabilities } from '@mico/protocol'
import { usePreferences } from '@renderer/hooks/use-preferences'
import {
  resetApprovalGrantsStoreForTests,
  resetContextMeasurementStoreForTests,
  resetToolOutputStoreForTests,
  resetWorkspaceStoreForTests
} from '@renderer/stores'
import { FakeChatAPI } from '@renderer/test/fake-chat-api'
import { stubWindowApi } from '@renderer/test/window-api'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { PreferencesAPI, SessionsAPI, WorkspacesAPI } from '@shared/ipc/contracts'
import type { FollowUp } from '@shared/ipc/schemas/follow-ups'
import { type Preferences, PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatWorkspaceState, useConversationTranscript } from '.'

type FakeSessionsAPI = { -readonly [K in keyof SessionsAPI]: SessionsAPI[K] }

class FakeWorkspaceChatAPI extends FakeChatAPI {
  readonly titleListeners = new Set<(update: { sessionId: string; title: string }) => void>()
  readonly compact = vi.fn<SessionsAPI['compact']>(async () => ({
    status: 'accepted',
    checkpointEventId: 'checkpoint-1'
  }))
  readonly cancelCompact = vi.fn<SessionsAPI['cancelCompact']>(async () => {})
  readonly createSession = vi.fn<SessionsAPI['create']>(async (input) => ({
    id: 'session-new',
    title: 'New chat',
    defaultProfile: null,
    sandboxMode: input.sandboxMode ?? 'workspace-write',
    approvalMode: input.approvalMode ?? 'ask',
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1
  }))
  readonly setExecutionModes = vi.fn<SessionsAPI['setExecutionModes']>(async (input) => ({
    id: input.sessionId,
    title: 'Saved chat',
    defaultProfile: null,
    sandboxMode: input.sandboxMode ?? 'workspace-write',
    approvalMode: input.approvalMode ?? 'ask',
    createdAt: 1,
    updatedAt: 4,
    lastActivityAt: 2
  }))
  readonly addProjectFromDialog = vi.fn<WorkspacesAPI['addFromDialog']>(async () => ({
    id: 'project-1',
    name: 'Project one',
    rootPath: '/projects/one',
    isDefault: false,
    available: true
  }))
  workspaceProjects: WorkspaceProject[] = []
  preferencesState: Preferences = PreferencesSchema.parse({
    desktop: {},
    skills: {},
    agents: {},
    workspace: {}
  })
  readonly preferenceListeners = new Set<(snapshot: Preferences) => void>()
  readonly preferences: PreferencesAPI = {
    get: async () => this.preferencesState,
    update: async (patch) => {
      this.preferencesState = PreferencesSchema.parse({
        desktop: { ...this.preferencesState.desktop, ...patch.desktop },
        skills: { ...this.preferencesState.skills, ...patch.skills },
        agents: { ...this.preferencesState.agents, ...patch.agents },
        workspace: { ...this.preferencesState.workspace, ...patch.workspace }
      })
      for (const listener of this.preferenceListeners) listener(this.preferencesState)
      return this.preferencesState
    },
    migrateLegacy: async () => this.preferencesState,
    onChange: (listener) => {
      this.preferenceListeners.add(listener)
      return () => {
        this.preferenceListeners.delete(listener)
      }
    }
  }
  readonly sessions: FakeSessionsAPI = {
    manage: vi.fn<SessionsAPI['manage']>(),
    toolRecovery: vi.fn<SessionsAPI['toolRecovery']>(),
    diagnostics: vi.fn<SessionsAPI['diagnostics']>(),
    cacheDiagnostics: vi.fn<SessionsAPI['cacheDiagnostics']>(),
    contextProjections: vi.fn<SessionsAPI['contextProjections']>(),
    contextProjectionDetail: vi.fn<SessionsAPI['contextProjectionDetail']>(),
    readArtifactPreview: vi.fn<SessionsAPI['readArtifactPreview']>(),
    planState: vi.fn<SessionsAPI['planState']>(),
    followUps: vi.fn<SessionsAPI['followUps']>(),
    compact: (sessionId) => this.compact(sessionId),
    cancelCompact: (sessionId) => this.cancelCompact(sessionId),
    create: (input) => this.createSession(input),
    delete: async (): Promise<void> => {},
    list: async () => [],
    load: async () => ({
      id: 'session-1',
      title: 'Saved chat',
      recovery: {
        runId: 'failed-run',
        turnId: 'turn',
        status: 'failed' as const,
        failure: { code: 'provider_error' as const, message: 'Offline' },
        canRetry: true
      },
      defaultProfile: null,
      sandboxMode: 'workspace-write' as const,
      approvalMode: 'ask' as const,
      createdAt: 1,
      updatedAt: 2,
      lastActivityAt: 2,
      messages: [
        { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Saved prompt' }] },
        {
          role: 'assistant' as const,
          parts: [{ type: 'text' as const, text: 'Saved answer' }],
          metadata: { completionState: 'stopped' as const }
        }
      ]
    }),
    rename: async () => ({
      id: 'session-1',
      title: 'Renamed chat',
      defaultProfile: null,
      createdAt: 1,
      updatedAt: 3,
      lastActivityAt: 2
    }),
    setThinkingEffort: async (): Promise<void> => {},
    setModelEntry: async (): Promise<void> => {},
    setExecutionModes: (input) => this.setExecutionModes(input),
    onTitleUpdated: (listener: (update: { sessionId: string; title: string }) => void) => {
      this.titleListeners.add(listener)
      return () => this.titleListeners.delete(listener)
    }
  }

  emitTitleUpdated(update: { sessionId: string; title: string }): void {
    for (const listener of this.titleListeners) listener(update)
  }
}

function exposeApi(chat: FakeWorkspaceChatAPI): void {
  stubWindowApi({
    chat,
    preferences: chat.preferences,
    sessions: chat.sessions,
    workspaces: {
      addFromDialog: () => chat.addProjectFromDialog(),
      list: async () => chat.workspaceProjects
    }
  })
}

function renderWorkspaceState(configure?: (api: FakeWorkspaceChatAPI) => void) {
  const api = new FakeWorkspaceChatAPI()
  configure?.(api)
  const load = api.sessions.load
  api.sessions.load = async (id) => {
    const loaded = await load(id)
    return {
      ...loaded,
      recovery:
        loaded.recovery === undefined
          ? {
              runId: 'failed-run',
              turnId: 'turn',
              status: 'failed' as const,
              failure: { code: 'provider_error' as const, message: 'Offline' },
              canRetry: true
            }
          : loaded.recovery
    }
  }
  exposeApi(api)
  const rendered = renderHook(() => {
    const workspace = useChatWorkspaceState()
    const { messages } = useConversationTranscript(workspace.session.transcript)
    return { ...workspace, transcriptMessages: messages }
  })
  return { api, ...rendered }
}

beforeEach(() => {
  resetWorkspaceStoreForTests()
  resetApprovalGrantsStoreForTests()
  resetContextMeasurementStoreForTests()
  resetToolOutputStoreForTests()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  resetWorkspaceStoreForTests()
  resetApprovalGrantsStoreForTests()
  resetContextMeasurementStoreForTests()
  resetToolOutputStoreForTests()
})

describe('useChatWorkspaceState', () => {
  it('user changes thinking effort when saving fails, then the previous effort and a retry message return', async () => {
    const { result } = renderWorkspaceState((api) => {
      api.sessions.setThinkingEffort = async () => {
        throw new Error('Storage unavailable')
      }
    })
    await act(async () => result.current.session.selectConversation('session-1'))
    const before = result.current.session.thinkingEffort
    await act(async () => result.current.session.setThinkingEffort('high'))
    expect(result.current.session.thinkingEffort).toBe(before)
    expect(result.current.session.activationError).toMatch(/save.*thinking effort/i)
  })

  it('user sends a draft when the host rejects admission, then it returns to the correct chat after navigation', async () => {
    const restoreDraft = vi.fn<(id: string) => void>()
    const { api, result } = renderWorkspaceState()
    await act(async () => {
      await result.current.responses.sendMessage({
        text: 'Long prompt',
        documents: [],
        restoreDraft
      })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => result.current.session.startNewChat())
    act(() =>
      api.emit({
        type: 'error',
        requestId: api.startedRequests[0].requestId,
        message: 'Too long',
        admissionRejected: true
      })
    )
    await waitFor(() => expect(restoreDraft).toHaveBeenCalledWith('session-new'))
    expect(result.current.session.activeSession).toBeNull()
  })

  it('user receives a completed task when drafting, then the sidebar updates without switching chats', async () => {
    const { api, result } = renderWorkspaceState()
    await waitFor(() => expect(result.current.isLoadingConversations).toBe(false))
    api.sessions.list = async () => [
      {
        id: 'new-task',
        title: 'Check code',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2
      }
    ]
    await act(async () => result.current.registerTaskConversation('new-task'))
    expect(result.current.conversations).toMatchObject([{ id: 'new-task', title: 'Check code' }])
    expect(result.current.session.activeSession).toBeNull()
  })

  it('user refreshes an idle conversation when switching branches, then the new transcript replaces the cached one', async () => {
    const { api, result } = renderWorkspaceState()
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.transcriptMessages).toHaveLength(2))
    const prior = await api.sessions.load('session-1')
    api.sessions.load = async () => ({
      ...prior,
      branchId: 'side',
      recovery: null,
      messages: [prior.messages[0]]
    })
    act(() => result.current.reloadConversation('session-1'))
    await waitFor(() => expect(result.current.transcriptMessages).toHaveLength(1))
    expect(result.current.session.activeConversation?.branchId).toBe('side')
    expect(result.current.responses.response.status).toBe('idle')
  })

  it('user leaves a chat when a branch change is in flight, then the late refresh preserves the new selection', async () => {
    const { api, result } = renderWorkspaceState()
    const load = api.sessions.load
    api.sessions.load = async (id) => ({ ...(await load(id)), id })
    await act(async () => result.current.session.selectConversation('first'))
    const reload = result.current.reloadConversation
    await act(async () => result.current.session.selectConversation('second'))
    const { composerFocusKey } = result.current.session
    await act(async () => reload('first'))
    expect(result.current.session.activeConversation?.id).toBe('second')
    expect(result.current.session.composerFocusKey).toBe(composerFocusKey)
  })

  it('user navigates back when the initial turn pinned a model, then the conversation retains that model', async () => {
    const { api, result } = renderWorkspaceState()
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Hello', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    const requestId = api.startedRequests[0].requestId
    act(() => {
      api.emit({
        type: 'context-measurement',
        requestId,
        measurement: {
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 20,
          modelEntryId: 'model-a'
        }
      })
      api.emit({ type: 'finish', requestId })
    })
    await waitFor(() => expect(result.current.session.selectedModelEntryId).toBe('model-a'))
    act(() => result.current.session.startNewChat())
    act(() => result.current.session.selectConversation('session-new'))
    expect(result.current.session.selectedModelEntryId).toBe('model-a')
  })

  it('user sends to an archived draft workspace when it disappears, then the default workspace is never substituted', async () => {
    const { api, result } = renderWorkspaceState()
    await act(async () => {
      await result.current.session.addProjectToNewChat()
    })
    await act(async () => {
      await result.current.session.refreshProjects()
    })
    await expect(
      result.current.responses.sendMessage({ text: 'Keep this here', documents: [] })
    ).rejects.toThrow(/workspace/i)
    expect(api.createSession).not.toHaveBeenCalled()
  })

  it('user opens a new task session when the sidebar is already loaded, then the session appears as the active chat', async () => {
    const { result } = renderWorkspaceState()
    await waitFor(() => expect(result.current.isLoadingConversations).toBe(false))
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    expect(result.current.session.activeConversation?.title).toBe('Saved chat')
  })

  it('user checks status when acknowledgement fails, then recovers the correction without resending', async () => {
    const { api, result } = renderWorkspaceState()
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Check tests', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() =>
      api.emit({
        type: 'context-measurement',
        requestId: api.startedRequests[0].requestId,
        measurement: { policyId: 'unicode-heuristic-v1', estimatedInputTokens: 42 }
      })
    )
    await waitFor(() => expect(result.current.responses.steering?.submit).toBeDefined())
    const submit = result.current.responses.steering?.submit
    api.steerTurn.mockRejectedValueOnce(new Error('Disconnected'))
    api.listSteering.mockRejectedValueOnce(new Error('Disconnected'))
    const recovered = vi.fn<() => void>()
    await act(async () => expect(await submit?.('Only Windows', recovered)).toBe(false))
    const request = api.steerTurn.mock.calls[0][0]
    expect(request.requestId).toBe(api.startedRequests[0].requestId)
    const receipt = { ...request, turnId: 'turn-1', turnOrdinal: 1, status: 'applied' as const }
    api.listSteering.mockResolvedValueOnce([receipt])
    await act(async () => {
      await result.current.responses.steering?.refresh()
    })
    expect(recovered).toHaveBeenCalledOnce()
    act(() => {
      api.emit({
        type: 'steering',
        requestId: request.requestId,
        receipt: { ...receipt, status: 'pending' }
      })
      api.emit({ type: 'finish', requestId: request.requestId })
    })
    await waitFor(() => expect(result.current.responses.steering?.submit).toBeUndefined())
    expect(result.current.responses.steering?.receipts).toEqual([receipt])
    await act(async () => expect(await submit?.('Stale correction')).toBe(false))
    expect(api.steerTurn).toHaveBeenCalledOnce()
  })

  it('user stops when admission is pending, then the next turn waits for the saved transcript', async () => {
    const saved = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['load']>>>()
    const { api, result } = renderWorkspaceState()
    const prior = await api.sessions.load('session-new')
    api.sessions.load = () => saved.promise
    act(
      () => void result.current.responses.sendMessage({ text: 'Before admission', documents: [] })
    )
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    await act(async () => result.current.responses.stopResponse())
    expect(result.current.responses.composerMode).toBe('disabled')
    await act(async () =>
      saved.resolve({ ...prior, id: 'session-new', messages: [], recovery: null })
    )
    await waitFor(() => expect(result.current.responses.composerMode).toBe('send'))
    expect(result.current.transcriptMessages).toHaveLength(0)
  })

  async function openQueuedConversation(items: FollowUp[], followUps?: SessionsAPI['followUps']) {
    const { api, result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => ({
        ...(await load(id)),
        recovery: null,
        followUps: [...items]
      })
      api.sessions.list = async () => [await load('session-1')]
      if (followUps) api.sessions.followUps = followUps
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.responses.followUps?.paused).toBe(true))
    const prior = result.current.responses.followUps
    act(() => prior?.setPaused(false))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    return { api, result, prior }
  }

  it('user moves the queue head when admission has started, then the pending order stays intact', async () => {
    const first = { id: 'first', text: 'Read logs' }
    const second = { id: 'second', text: 'Report findings' }
    const { api, result, prior } = await openQueuedConversation([first, second])
    await act(async () => prior?.swap(first.id, second.id))
    expect(api.sessions.followUps).not.toHaveBeenCalled()
    expect(result.current.responses.followUps?.items).toEqual([second])
    expect(api.startedRequests[0]).toMatchObject({
      requestId: 'follow-up:first',
      source: { kind: 'queued', itemId: first.id }
    })
  })

  it.each(['stop', 'error', 'host cancellation'])(
    'user sees a queued turn interrupted by %s when admission is pending, then the message returns to the queue only',
    async (outcome) => {
      const item = { id: 'saved', text: 'Check Windows' }
      const { api, result } = await openQueuedConversation([item], async () => [item])
      expect(result.current.transcriptMessages.at(-1)?.parts[0]).toMatchObject({ text: item.text })
      act(() => {
        if (outcome === 'stop') result.current.responses.stopResponse()
        else if (outcome === 'host cancellation')
          api.emit({ type: 'cancelled', requestId: 'follow-up:saved' })
        else
          api.emit({
            type: 'error',
            requestId: 'follow-up:saved',
            message: 'Input budget exceeded.'
          })
      })
      await waitFor(() => expect(result.current.transcriptMessages).toHaveLength(2))
      expect(result.current.responses.followUps).toMatchObject({ paused: true, items: [item] })
      expect(result.current.responses.errorMessage).toBe(
        outcome === 'error' ? 'Input budget exceeded.' : undefined
      )
      expect(api.startedRequests).toHaveLength(1)
    }
  )

  it.each(['commit', 'rollback'])(
    'user queues a second message when the first is cancelled after %s, then only pending messages stay paused',
    async (outcome) => {
      const first = { id: 'saved', text: 'Check Windows' }
      const saved = Promise.withResolvers<void>()
      const refresh = Promise.withResolvers<void>()
      const items = [first]
      const { api, result } = await openQueuedConversation(items, async (input) => {
        if (input.action === 'add') {
          items.push({ id: input.id, text: input.text })
          // The add reply includes the head before the host decides its admission.
          const snapshot = [...items]
          await saved.promise
          return snapshot
        }
        if (input.action !== 'list') throw new Error('Expected a queue refresh')
        await refresh.promise
        return [...items]
      })
      act(() => void result.current.responses.followUps?.add('Report findings'))
      expect(items).toHaveLength(2)
      const second = items[1]
      if (outcome === 'commit') {
        items.shift()
        const load = api.sessions.load
        api.sessions.load = async (id) => {
          const prior = await load(id)
          return {
            ...prior,
            messages: [
              ...prior.messages,
              { role: 'user', parts: [{ type: 'text', text: first.text }] }
            ]
          }
        }
      }
      act(() => api.emit({ type: 'cancelled', requestId: 'follow-up:saved' }))
      await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
      await act(async () => saved.resolve())
      expect(result.current.responses.followUps).toMatchObject({
        paused: true,
        busy: true,
        items: [second]
      })
      await act(async () => refresh.resolve())
      expect(result.current.responses.followUps).toMatchObject({
        paused: true,
        busy: false,
        items: outcome === 'commit' ? [second] : [first, second]
      })
      expect(result.current.transcriptMessages).toHaveLength(outcome === 'commit' ? 3 : 2)
      expect(api.startedRequests).toHaveLength(1)
    }
  )

  it('user repeats a task when the first queue receipt was lost, then the new task has its own identity', async () => {
    const adds: string[] = []
    const recovered = vi.fn<() => void>()
    const { api, result } = renderWorkspaceState((api) => {
      api.sessions.followUps = async (input) => {
        if (input.action === 'add') {
          adds.push(input.id)
          if (adds.length === 1) throw new Error('Lost reply')
          return [{ id: input.id, text: input.text }]
        }
        return [{ id: adds[0], text: 'Run tests' }]
      }
    })
    act(() => void result.current.responses.sendMessage({ text: 'First', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    await act(async () => {
      expect(await result.current.responses.followUps?.add('Run tests', recovered)).toBe(false)
    })
    expect(result.current.responses.followUps?.error).toMatch(/refresh/i)
    await act(async () => {
      expect(await result.current.responses.followUps?.add('Other task')).toBe(false)
    })
    expect(adds).toHaveLength(1)
    expect(recovered).not.toHaveBeenCalled()
    await act(async () => result.current.responses.followUps?.refresh())
    expect(recovered).toHaveBeenCalledOnce()
    expect(result.current.responses.followUps).toMatchObject({
      paused: true,
      items: [{ id: adds[0], text: 'Run tests' }]
    })
    act(() => result.current.responses.followUps?.setPaused(false))
    act(() => api.emit({ type: 'finish', requestId: api.startedRequests[0].requestId }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(2))
    await act(async () => {
      expect(await result.current.responses.followUps?.add('Run tests')).toBe(true)
    })
    expect(new Set(adds).size).toBe(2)
  })

  it('user queues a message when the reply ends during save, then the acknowledged text starts exactly once', async () => {
    const pending = Promise.withResolvers<void>()
    let sentId = ''
    const { api, result } = renderWorkspaceState((api) => {
      api.sessions.followUps = async (input) => {
        if (input.action !== 'add') throw new Error('Expected an add')
        sentId = input.id
        await pending.promise
        return [{ id: sentId, text: input.text }]
      }
    })
    act(() => void result.current.responses.sendMessage({ text: 'First', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => void result.current.responses.followUps?.add('Next'))
    act(() => api.emit({ type: 'finish', requestId: api.startedRequests[0].requestId }))
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    expect(api.startedRequests).toHaveLength(1)
    await act(async () => pending.resolve())
    await waitFor(() => expect(api.startedRequests).toHaveLength(2))
    expect(api.startedRequests[1]).toMatchObject({
      sessionId: 'session-new',
      requestId: `follow-up:${sentId}`,
      source: { kind: 'queued', itemId: sentId },
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Next' }] }
    })
    act(() => api.emit({ type: 'finish', requestId: api.startedRequests[1].requestId }))
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    expect(api.startedRequests).toHaveLength(2)
  })

  it('user queues a message when the host cancels during save, then it stays paused after acknowledgement', async () => {
    const pending = Promise.withResolvers<void>()
    const { api, result } = renderWorkspaceState((api) => {
      // Admission was cancelled before the first turn was recorded.
      const load = api.sessions.load
      api.sessions.load = async (id) => ({ ...(await load(id)), id, messages: [], recovery: null })
      api.sessions.followUps = async (input) => {
        if (input.action !== 'add') throw new Error('Expected an add')
        await pending.promise
        return [{ id: input.id, text: input.text }]
      }
    })
    act(() => void result.current.responses.sendMessage({ text: 'First', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => void result.current.responses.followUps?.add('Next'))
    act(() => api.emit({ type: 'cancelled', requestId: api.startedRequests[0].requestId }))
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    await act(async () => pending.resolve())
    expect(result.current.responses.followUps).toMatchObject({
      paused: true,
      items: [{ text: 'Next' }]
    })
    expect(api.startedRequests).toHaveLength(1)
  })

  it('user navigates after measurement when sending again, then estimates stay isolated and reset', async () => {
    const { api, result } = renderWorkspaceState()
    act(() => void result.current.responses.sendMessage({ text: 'First', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    const first = api.startedRequests[0].requestId
    act(() =>
      api.emit({
        type: 'context-measurement',
        requestId: first,
        measurement: {
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 42,
          applicationInputBudgetTokens: 500,
          shortenedToolResults: 1
        }
      })
    )
    expect(result.current.responses.contextMeasurement).toMatchObject({
      estimatedInputTokens: 42,
      applicationInputBudgetTokens: 500,
      shortenedToolResults: 1
    })
    expect(result.current.responses.response.status).toBe('submitted')
    act(() => result.current.session.startNewChat())
    expect(result.current.responses.contextMeasurement).toBeUndefined()
    act(() => result.current.session.selectConversation('session-new'))
    await waitFor(() =>
      expect(result.current.responses.contextMeasurement?.estimatedInputTokens).toBe(42)
    )
    act(() => api.emit({ type: 'finish', requestId: first }))
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Next', documents: [] })
    })
    expect(result.current.responses.contextMeasurement).toBeUndefined()
    act(() =>
      api.emit({
        type: 'context-measurement',
        requestId: first,
        measurement: { policyId: 'unicode-heuristic-v1', estimatedInputTokens: 999 }
      })
    )
    expect(result.current.responses.contextMeasurement).toBeUndefined()
    act(() => api.emit({ type: 'finish', requestId: api.startedRequests[1].requestId }))
  })
  it('user deletes a responding conversation when cancellation is pending, then sending stays blocked through deletion', async () => {
    const stopped = Promise.withResolvers<void>()
    const deleted = Promise.withResolvers<void>()
    const { api, result } = renderWorkspaceState((api) => {
      api.abortTurn = () => stopped.promise
      api.sessions.delete = () => deleted.promise
    })
    act(() => void result.current.responses.sendMessage({ text: 'First', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    let deleting!: Promise<void>
    act(() => {
      deleting = result.current.deleteConversation('session-new')
    })
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      expect(
        await result.current.responses.sendMessage({ text: 'Keep draft', documents: [] })
      ).toBe(false)
    })
    await act(async () => {
      stopped.resolve()
      await stopped.promise
    })
    await act(async () => {
      expect(
        await result.current.responses.sendMessage({ text: 'Keep draft', documents: [] })
      ).toBe(false)
    })
    expect(api.startedRequests).toHaveLength(1)
    await act(async () => {
      deleted.resolve()
      await deleting
    })
    expect(result.current.session.activeConversation).toBeNull()
  })
  it('user starts a new response after one cancellation confirmation when another returns late, then the new response stays active', async () => {
    const first = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    let aborts = 0
    const { api, result } = renderWorkspaceState((api) => {
      api.abortTurn = async () => {
        aborts += 1
        if (aborts === 1) throw new Error('IPC unavailable')
        await (aborts === 2 ? first.promise : late.promise)
      }
      const load = api.sessions.load
      api.sessions.load = async (id) => ({ ...(await load(id)), recovery: null })
    })
    act(() => void result.current.responses.sendMessage({ text: 'First', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => result.current.responses.stopResponse())
    await waitFor(() => expect(result.current.responses.response.status).toBe('error'))
    act(() => result.current.session.selectConversation('session-new'))
    await waitFor(() => expect(aborts).toBe(2))
    act(() => result.current.session.selectConversation('session-new'))
    await waitFor(() => expect(aborts).toBe(3))
    await act(async () => {
      first.resolve()
      await first.promise
    })
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    await act(async () => {
      expect(
        await result.current.responses.sendMessage({ text: 'New request', documents: [] })
      ).toBe(true)
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(2))
    await act(async () => {
      late.resolve()
      await late.promise
    })
    expect(result.current.responses.response.status).toBe('submitted')
    expect(result.current.transcriptMessages.at(-1)).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', text: 'New request' }]
    })
  })

  it('user retries stop when the first confirmation fails, then an unsaved prompt returns before sending resumes', async () => {
    const restoreDraft = vi.fn<(id: string) => void>()
    const confirmation = Promise.withResolvers<void>()
    const { api, result } = renderWorkspaceState((api) => {
      api.abortTurn = async (requestId) => {
        api.abortedRequestIds.push(requestId)
        if (api.abortedRequestIds.length === 1) throw new Error('IPC unavailable')
        await confirmation.promise
      }
      const load = api.sessions.load
      api.sessions.load = async (id) => ({ ...(await load(id)), id, messages: [], recovery: null })
    })
    await act(async () => {
      await result.current.responses.sendMessage({
        text: 'Unrecorded',
        documents: [],
        restoreDraft
      })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    const requestId = api.startedRequests[0].requestId
    act(() => result.current.responses.stopResponse())
    await waitFor(() => expect(result.current.responses.response.status).toBe('error'))
    expect(result.current.responses.composerMode).toBe('disabled')
    act(() => {
      result.current.responses.stopResponse()
      result.current.responses.stopResponse()
    })
    expect(result.current.responses.response.status).toBe('settling')
    expect(api.abortedRequestIds).toEqual([requestId, requestId])
    expect(restoreDraft).not.toHaveBeenCalled()
    await act(async () => confirmation.resolve())
    await waitFor(() => expect(result.current.responses.composerMode).toBe('send'))
    expect(restoreDraft).toHaveBeenCalledExactlyOnceWith('session-new')
    expect(api.startedRequests).toHaveLength(1)
    expect(result.current.transcriptMessages).toHaveLength(0)
  })

  it('user reopens after failed cancellation acknowledgement when confirmation succeeds, then sending is unlocked', async () => {
    let aborts = 0
    const { api, result } = renderWorkspaceState((api) => {
      api.abortTurn = async () => {
        aborts += 1
        if (aborts === 1) throw new Error('IPC unavailable')
      }
      const load = api.sessions.load
      api.sessions.load = async (id) => ({ ...(await load(id)), recovery: null })
    })
    act(() => void result.current.responses.sendMessage({ text: 'First', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => result.current.responses.stopResponse())
    await waitFor(() => expect(result.current.responses.response.status).toBe('error'))
    await act(async () => {
      expect(
        await result.current.responses.sendMessage({ text: 'Keep draft', documents: [] })
      ).toBe(false)
    })
    act(() => result.current.session.selectConversation('session-new'))
    await waitFor(() => expect(aborts).toBe(2))
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    await act(async () => {
      expect(
        await result.current.responses.sendMessage({ text: 'Keep draft', documents: [] })
      ).toBe(true)
    })
  })

  it('user sends again when an earlier retry load returns, then new messages remain active', async () => {
    const deferred = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['load']>>>()
    let loads = 0
    const { api, result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => {
        loads += 1
        if (loads === 2) return deferred.promise
        return load(id)
      }
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.responses.response.status).toBe('error'))
    act(() => result.current.responses.retryResponse())
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => api.emit({ type: 'finish', requestId: api.startedRequests[0].requestId }))
    await waitFor(() => expect(loads).toBe(2))
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'New prompt', documents: [] })
    })
    await act(async () => {
      deferred.resolve({
        id: 'session-1',
        title: 'Saved',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 1,
        lastActivityAt: 1,
        recovery: null,
        messages: [{ role: 'assistant', parts: [{ type: 'text', text: 'Old restored reply' }] }]
      })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(2))
    expect(result.current.responses.response.status).toBe('submitted')
    expect(result.current.transcriptMessages.at(-1)?.parts).toEqual([
      { type: 'text', text: 'New prompt' }
    ])
  })
  it('user retries when error recovery loading fails, then cached reselect restores saved messages', async () => {
    let loads = 0
    const { api, result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => {
        loads += 1
        if (loads === 2) throw new Error('Storage unavailable')
        const saved = await load(id)
        return loads > 2
          ? {
              ...saved,
              recovery: null,
              messages: [
                { role: 'user', parts: [{ type: 'text', text: 'Saved prompt' }] },
                { role: 'assistant', parts: [{ type: 'text', text: 'Durable answer' }] }
              ]
            }
          : saved
      }
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.responses.response.status).toBe('error'))
    act(() => result.current.responses.retryResponse())
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() =>
      api.emit({
        type: 'error',
        requestId: api.startedRequests[0].requestId,
        message: 'Retry failed'
      })
    )
    await waitFor(() =>
      expect(result.current.responses.response).toMatchObject({ status: 'error', canRetry: false })
    )
    await waitFor(() => expect(loads).toBe(2))
    expect(result.current.responses.response).toMatchObject({
      message: expect.stringContaining('reload')
    })
    await waitFor(() =>
      expect(result.current.responses.response).toMatchObject({ status: 'error', canRetry: false })
    )
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    expect(result.current.transcriptMessages.at(-1)?.parts).toEqual([
      { type: 'text', text: 'Durable answer', state: 'done' }
    ])
    expect(loads).toBe(3)
  })
  it('user navigates when first-send creation is delayed, then the new response stays in the background', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['create']>>>()
    const { api, result } = renderWorkspaceState((api) => {
      api.createSession.mockImplementationOnce(() => pending.promise)
    })
    let sending: Promise<boolean>
    act(() => {
      sending = result.current.responses.sendMessage({ text: 'First message', documents: [] })
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    await act(async () => {
      pending.resolve({
        id: 'session-new',
        title: 'New chat',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 1,
        lastActivityAt: 1
      })
      await sending
    })
    expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    await waitFor(() => expect(api.startedRequests[0]?.sessionId).toBe('session-new'))
  })

  it('user opens a project when a conversation is active, then the empty draft targets that project', async () => {
    const { api, result } = renderWorkspaceState((api) => {
      api.workspaceProjects = [
        {
          id: 'project-default',
          name: 'Default workspace',
          rootPath: '/projects/default',
          isDefault: true,
          available: true
        },
        {
          id: 'project-two',
          name: 'Project two',
          rootPath: '/projects/two',
          isDefault: false,
          available: true
        }
      ]
    })
    await waitFor(() => expect(result.current.session.activeProject?.id).toBe('project-default'))
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )

    act(() =>
      result.current.session.startNewChat({
        id: 'project-two',
        name: 'Project two',
        rootPath: '/projects/two',
        isDefault: false,
        available: true
      })
    )

    expect(result.current.session.activeSession).toBeNull()
    expect(result.current.session.activeProject).toMatchObject({
      id: 'project-two',
      name: 'Project two'
    })

    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Hello', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    expect(api.createSession).toHaveBeenCalledWith({
      title: 'New chat',
      projectId: 'project-two',
      sandboxMode: 'workspace-write',
      approvalMode: 'ask'
    })
  })

  it('user leaves a conversation when its model refresh callback resumes, then the current capabilities stay selected', async () => {
    const capabilities = Promise.withResolvers<ModelReasoningCapabilities | null>()
    const { result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => ({ ...(await load(id)), id })
      api.getCapabilities = async (sessionId?: string) =>
        sessionId === 'second'
          ? capabilities.promise
          : { selectableEfforts: ['low'], defaultEffort: 'low' }
    })
    act(() => result.current.session.selectConversation('first'))
    await waitFor(() => expect(result.current.session.activeSession?.conversationId).toBe('first'))
    const previousRefresh = result.current.session.refreshCapabilities
    act(() => result.current.session.selectConversation('second'))
    await waitFor(() => expect(result.current.session.activeSession?.conversationId).toBe('second'))
    act(() => result.current.session.setThinkingEffort('high'))
    await act(async () => {
      await previousRefresh()
      capabilities.resolve({ selectableEfforts: ['high'], defaultEffort: 'high' })
      await capabilities.promise
    })
    expect(result.current.session.reasoningCapabilities).toEqual({
      selectableEfforts: ['high'],
      defaultEffort: 'high'
    })
    expect(result.current.session.thinkingEffort).toBe('high')
  })

  it('user changes to a model without reasoning when refreshing capabilities, then effort resets', async () => {
    const { result } = renderWorkspaceState()
    act(() => result.current.session.setThinkingEffort('high'))
    await act(async () => {
      await result.current.session.refreshCapabilities()
    })
    expect(result.current.session.thinkingEffort).toBe('none')
  })

  it('user chooses Auto when a draft is open, then only the new chat accepts edits', async () => {
    const { api, result } = renderWorkspaceState()
    const agentsPrefs = renderHook(() => usePreferences('agents'))
    await waitFor(() => expect(agentsPrefs.result.current.value).toBeDefined())
    expect(result.current.session.approvalMode).toBe('ask')
    await act(async () => {
      await agentsPrefs.result.current.patch({ defaultApprovalMode: 'auto' })
    })
    await waitFor(() => expect(result.current.session.approvalMode).toBe('auto'))
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Update the notes', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests[0]?.approvalMode).toBe('auto'))
    await act(async () => {
      await agentsPrefs.result.current.patch({ defaultApprovalMode: 'ask' })
    })
    expect(result.current.session.approvalMode).toBe('auto')

    await act(async () => {
      await agentsPrefs.result.current.patch({ defaultApprovalMode: 'auto' })
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    expect(result.current.session.approvalMode).toBe('ask')
  })

  it('user chooses Request in a draft when defaults change, then the request still asks before edits', async () => {
    const { api, result } = renderWorkspaceState()
    const agentsPrefs = renderHook(() => usePreferences('agents'))
    await waitFor(() => expect(agentsPrefs.result.current.value).toBeDefined())
    await act(async () => {
      await agentsPrefs.result.current.patch({ defaultApprovalMode: 'auto' })
    })
    act(() => result.current.session.setExecutionModes({ approvalMode: 'ask' }))
    await act(async () => {
      await agentsPrefs.result.current.patch({ defaultApprovalMode: 'ask' })
      await agentsPrefs.result.current.patch({ defaultApprovalMode: 'auto' })
    })
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Review the notes', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests[0]?.approvalMode).toBe('ask'))
    act(() => result.current.session.startNewChat())
    expect(result.current.session.approvalMode).toBe('auto')
    act(() => result.current.session.selectConversation('session-new'))
    expect(result.current.session.approvalMode).toBe('ask')
  })

  it('user reopens a saved chat when execution modes were persisted, then sandbox and approval modes hydrate without resetting', async () => {
    const { api, result } = renderWorkspaceState((fake) => {
      const load = fake.sessions.load
      fake.sessions.load = async (id) => ({
        ...(await load(id)),
        recovery: null,
        sandboxMode: 'read-only',
        approvalMode: 'plan'
      })
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    expect(result.current.session.sandboxMode).toBe('read-only')
    expect(result.current.session.approvalMode).toBe('plan')

    await act(async () => {
      result.current.session.setExecutionModes({
        sandboxMode: 'workspace-write',
        approvalMode: 'auto'
      })
    })
    expect(api.setExecutionModes).toHaveBeenCalledWith({
      sessionId: 'session-1',
      sandboxMode: 'workspace-write',
      approvalMode: 'auto'
    })
    expect(result.current.session.sandboxMode).toBe('workspace-write')
    expect(result.current.session.approvalMode).toBe('auto')

    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Check modes', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    expect(api.startedRequests[0]).toMatchObject({
      sandboxMode: 'workspace-write',
      approvalMode: 'auto'
    })
  })

  it('user opens a legacy session without saved modes when preferences customize defaults, then preference defaults apply instead of hardcoded ask', async () => {
    const { result } = renderWorkspaceState((fake) => {
      const load = fake.sessions.load
      fake.sessions.load = async (id) => {
        const loaded = await load(id)
        const { sandboxMode: _s, approvalMode: _a, ...legacy } = loaded
        return { ...legacy, recovery: null }
      }
    })
    const agentsPrefs = renderHook(() => usePreferences('agents'))
    await waitFor(() => expect(agentsPrefs.result.current.value).toBeDefined())
    await act(async () => {
      await agentsPrefs.result.current.patch({
        defaultSandboxMode: 'read-only',
        defaultApprovalMode: 'plan'
      })
    })
    await waitFor(() => {
      expect(result.current.session.sandboxMode).toBe('read-only')
      expect(result.current.session.approvalMode).toBe('plan')
    })

    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    expect(result.current.session.sandboxMode).toBe('read-only')
    expect(result.current.session.approvalMode).toBe('plan')
  })

  it('user changes execution modes on a saved chat when persistence fails, then modes roll back with an error message', async () => {
    const { result } = renderWorkspaceState((fake) => {
      fake.setExecutionModes.mockRejectedValueOnce(new Error('Disk full'))
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )

    await act(async () => {
      result.current.session.setExecutionModes({ approvalMode: 'auto' })
    })

    await waitFor(() =>
      expect(result.current.session.activationError).toMatch(/save.*execution modes/i)
    )
    expect(result.current.session.approvalMode).toBe('ask')
  })

  it('user changes thinking depth when a chat is open, then only new chats use the preference', async () => {
    const { api, result } = renderWorkspaceState((api) => {
      api.getCapabilities = async () => ({
        selectableEfforts: ['low', 'high'],
        defaultEffort: 'low'
      })
    })
    const desktopPrefs = renderHook(() => usePreferences('desktop'))
    await waitFor(() => expect(desktopPrefs.result.current.value).toBeDefined())
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    act(() => result.current.session.setThinkingEffort('low'))
    await act(async () => {
      await desktopPrefs.result.current.patch({ defaultThinkingDepth: 'high' })
    })
    expect(result.current.session.thinkingEffort).toBe('low')
    act(() => result.current.session.startNewChat())
    await waitFor(() => expect(result.current.session.thinkingEffort).toBe('high'))
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Explain this', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests[0]?.thinkingEffort).toBe('high'))
    act(() => result.current.session.selectConversation('session-1'))
    expect(result.current.session.thinkingEffort).toBe('low')
  })

  it('user selects two conversations when loads finish in reverse, then the latest selection stays active', async () => {
    const first = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['load']>>>()
    const second = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['load']>>>()
    const { api, result } = renderWorkspaceState((api) => {
      api.sessions.load = (id) => (id === 'first' ? first.promise : second.promise)
    })
    const saved = {
      id: 'second',
      title: 'Second',
      defaultProfile: null,
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      messages: []
    }
    act(() => {
      result.current.session.selectConversation('first')
      result.current.session.selectConversation('second')
    })
    await act(async () => {
      second.resolve(saved)
      await second.promise
    })
    await waitFor(() => expect(result.current.session.activeSession?.conversationId).toBe('second'))
    await act(async () => {
      first.resolve({ ...saved, id: 'first', title: 'First' })
      await first.promise
    })
    expect(result.current.session.activeSession?.conversationId).toBe('second')
    expect(api.startedRequests).toEqual([])
  })

  it('user sends when another chat is opening, then the old chat receives nothing', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['load']>>>()
    const { api, result } = renderWorkspaceState()
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.session.activeConversation?.id).toBe('session-1'))
    const send = result.current.responses.sendMessage
    const load = api.sessions.load
    api.sessions.load = (id) => (id === 'next' ? pending.promise : load(id))
    act(() => result.current.session.selectConversation('next'))
    expect(result.current.session.pendingConversationId).toBe('next')
    expect(result.current.responses.composerMode).toBe('disabled')
    expect(await send({ text: 'Only for next', documents: [] })).toBe(false)
    expect(api.startedRequests).toEqual([])
    await act(async () => {
      pending.reject(new Error('Unavailable'))
    })
    expect(result.current.session.pendingConversationId).toBeNull()
    expect(result.current.session.failedConversationId).toBe('next')
    expect(result.current.session.activeConversation?.id).toBe('session-1')
    api.sessions.load = async (id) => ({ ...(await load(id)), branchId: 'updated' })
    act(() => result.current.reloadConversation('session-1'))
    await waitFor(() => expect(result.current.session.activeConversation?.branchId).toBe('updated'))
  })

  it('user changes modes when a load failed, then the new error cannot retry navigation', async () => {
    const { api, result } = renderWorkspaceState()
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.session.activeConversation?.id).toBe('session-1'))
    api.sessions.load = async () => {
      throw new Error('Unavailable')
    }
    await act(async () => result.current.session.selectConversation('missing'))
    expect(result.current.session.failedConversationId).toBe('missing')
    api.setExecutionModes.mockRejectedValueOnce(new Error('Offline'))
    await act(async () => result.current.session.setExecutionModes({ sandboxMode: 'read-only' }))
    await waitFor(() =>
      expect(result.current.session.activationError).toMatch(/save.*execution modes/i)
    )
    expect(result.current.session.failedConversationId).toBeNull()
  })

  it('user opens history when workspaces load slowly, then messages appear first', async () => {
    const catalog = Promise.withResolvers<WorkspaceProject[]>()
    const api = new FakeWorkspaceChatAPI()
    const load = api.sessions.load
    api.sessions.load = async (id) => ({
      ...(await load(id)),
      projectId: 'p',
      cwd: '/project'
    })
    const list = vi
      .fn<WorkspacesAPI['list']>()
      .mockResolvedValueOnce([])
      .mockReturnValue(catalog.promise)
    stubWindowApi({
      chat: api,
      preferences: api.preferences,
      sessions: api.sessions,
      workspaces: { list }
    })
    const { result } = renderHook(() => useChatWorkspaceState())
    await waitFor(() => expect(result.current.isLoadingConversations).toBe(false))
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.session.activeConversation?.id).toBe('session-1'))
    expect(result.current.session.activeProject?.rootPath).toBe('/project')
    expect(result.current.isLoadingConversations).toBe(false)
    await act(async () => {
      catalog.resolve([
        { id: 'p', rootPath: '/project', isDefault: false, name: 'Project', available: true }
      ])
    })
    expect(result.current.session.activeProject).toMatchObject({ name: 'Project', available: true })
  })

  it('user starts a new chat when a saved conversation is loading, then its late load cannot reopen it', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['load']>>>()
    const { result } = renderWorkspaceState((api) => {
      api.sessions.load = () => pending.promise
    })
    act(() => {
      result.current.session.selectConversation('saved')
      result.current.session.startNewChat()
    })
    await act(async () => {
      pending.resolve({
        id: 'saved',
        title: 'Saved',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 1,
        lastActivityAt: 1,
        messages: []
      })
      await pending.promise
    })
    expect(result.current.session.activeSession).toBeNull()
  })

  it('user changes a model then navigates when saving is delayed, then the new conversation keeps its model', async () => {
    const pending = Promise.withResolvers<void>()
    const { result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => ({
        ...(await load(id)),
        id,
        defaultProfile: {
          modelEntryId: `${id}-model`,
          modelId: 'model',
          providerId: 'provider',
          thinkingEffort: 'high',
          configurationDigest: 'digest'
        }
      })
      api.sessions.setModelEntry = () => pending.promise
    })
    act(() => result.current.session.selectConversation('first'))
    await waitFor(() => expect(result.current.session.activeSession?.conversationId).toBe('first'))
    const change = result.current.session.setSessionModelEntry('changed')
    act(() => result.current.session.selectConversation('second'))
    await waitFor(() => expect(result.current.session.activeSession?.conversationId).toBe('second'))
    await act(async () => {
      pending.resolve()
      await change
    })
    expect(result.current.session.selectedModelEntryId).toBe('second-model')
    act(() => result.current.session.selectConversation('first'))
    expect(result.current.session.selectedModelEntryId).toBe('changed')
  })

  it('user navigates while a retry starts when efforts differ, then the sending session keeps its effort', async () => {
    const { api, result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => ({ ...(await load(id)), id })
    })
    act(() => result.current.session.selectConversation('first'))
    await waitFor(() => expect(result.current.session.activeSession?.conversationId).toBe('first'))
    act(() => result.current.session.setThinkingEffort('high'))
    act(() => result.current.responses.retryResponse())
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => result.current.session.selectConversation('second'))
    await waitFor(() => expect(result.current.session.activeSession?.conversationId).toBe('second'))
    act(() => result.current.session.setThinkingEffort('low'))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    expect(api.startedRequests[0]).toMatchObject({ sessionId: 'first', thinkingEffort: 'high' })
  })

  it('user cannot load a conversation when storage fails, then a retry message appears', async () => {
    const { result } = renderWorkspaceState((api) => {
      api.sessions.load = async () => {
        throw new Error('Storage unavailable')
      }
    })
    act(() => result.current.session.selectConversation('saved'))
    await waitFor(() =>
      expect(result.current.session.activationError).toBe(
        'Could not open this conversation. Select it again to retry.'
      )
    )
    expect(result.current.session.activeSession).toBeNull()
  })

  it('user reloads project history when sessions are listed, then workspace metadata is retained', async () => {
    const savedSession = {
      id: 'session-1',
      title: 'Saved chat',
      projectId: 'mico',
      cwd: '/projects/mico',
      defaultProfile: null,
      createdAt: 1,
      updatedAt: 2,
      lastActivityAt: 2
    }
    const { result } = renderWorkspaceState((api) => {
      api.sessions.list = async () => [savedSession]
    })

    await waitFor(() => expect(result.current.conversations).toHaveLength(1))

    expect(result.current.conversations[0]).toMatchObject({
      id: 'session-1',
      projectId: 'mico',
      cwd: '/projects/mico',
      lastActivityAt: 2
    })
  })

  it('user starts new chats in the default workspace when sending, then it is used', async () => {
    const { api, result } = renderWorkspaceState((api) => {
      api.workspaceProjects = [
        {
          id: 'project-1',
          name: 'Archived never shown',
          rootPath: '/projects/one',
          isDefault: false,
          available: true
        },
        {
          id: 'project-2',
          name: 'Default workspace',
          rootPath: '/projects/two',
          isDefault: true,
          available: true
        }
      ]
    })

    await waitFor(() =>
      expect(result.current.session.activeProject).toMatchObject({
        id: 'project-2',
        name: 'Default workspace'
      })
    )

    await act(async () => {
      expect(await result.current.responses.sendMessage({ text: 'Hello', documents: [] })).toBe(
        true
      )
    })

    expect(api.createSession).toHaveBeenCalledWith({
      title: 'New chat',
      projectId: 'project-2',
      sandboxMode: 'workspace-write',
      approvalMode: 'ask'
    })
  })

  it('user cannot send another turn when one is responding, then the send is declined', async () => {
    const { api, result } = renderWorkspaceState()
    const content = {
      text: '',
      documents: [{ type: 'document' as const, name: 'index.ts', text: 'export {}' }]
    }

    await act(async () => {
      expect(await result.current.responses.sendMessage(content)).toBe(true)
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    await act(async () => {
      expect(await result.current.responses.sendMessage(content)).toBe(false)
    })
    expect(api.startedRequests).toHaveLength(1)
  })

  it('user submits twice before the next render when a session is open, then only one request starts', async () => {
    const { api, result } = renderWorkspaceState()
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.session.transcript).not.toBeNull())

    await act(async () => {
      const first = result.current.responses.sendMessage({ text: 'First', documents: [] })
      const second = result.current.responses.sendMessage({ text: 'Second', documents: [] })
      expect(await first).toBe(true)
      expect(await second).toBe(false)
    })

    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    expect(api.startedRequests[0].userMessage.parts).toEqual([{ type: 'text', text: 'First' }])
  })

  it('user can resend when session creation fails, then the retry succeeds', async () => {
    let failCreation: ((reason: Error) => void) | undefined
    const { api, result } = renderWorkspaceState((api) => {
      api.createSession.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failCreation = reject
          })
      )
    })
    const content = {
      text: 'Review this file',
      documents: [{ type: 'document' as const, name: 'index.ts', text: 'export {}' }]
    }

    const pending = result.current.responses.sendMessage(content)
    expect(pending).toBeInstanceOf(Promise)
    await act(async () => {
      expect(await result.current.responses.sendMessage(content)).toBe(false)
      failCreation?.(new Error('Session storage unavailable'))
      await expect(pending).rejects.toThrow('Session storage unavailable')
    })
    expect(result.current.session.activeConversation).toBeNull()
    expect(api.startedRequests).toEqual([])

    await act(async () => {
      expect(await result.current.responses.sendMessage(content)).toBe(true)
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
  })

  it.each([
    { existing: false, text: '' },
    { existing: false, text: 'Review this code' },
    { existing: true, text: '' },
    { existing: true, text: 'Review this code' }
  ])(
    'user sends documents with text "$text" when in an existing=$existing session, then the request carries them',
    async ({ existing, text }) => {
      const { api, result } = renderWorkspaceState()
      if (existing) act(() => result.current.session.selectConversation('session-1'))
      await waitFor(() => expect(Boolean(result.current.session.transcript)).toBe(existing))

      await act(async () => {
        expect(
          await result.current.responses.sendMessage({
            text,
            documents: [{ type: 'document', name: 'index.ts', text: 'export {}' }]
          })
        ).toBe(true)
      })

      await waitFor(() => expect(api.startedRequests).toHaveLength(1))
      expect(api.startedRequests[0]).toMatchObject({
        sessionId: existing ? 'session-1' : 'session-new',
        userMessage: {
          role: 'user',
          parts: text
            ? [
                { type: 'text', text: 'Review this code' },
                { type: 'document', name: 'index.ts', text: 'export {}' }
              ]
            : [{ type: 'document', name: 'index.ts', text: 'export {}' }]
        }
      })
      expect(api.createSession).toHaveBeenCalledTimes(existing ? 0 : 1)
    }
  )

  it('user sends nothing when text and documents are empty, then no session is created', async () => {
    const { api, result } = renderWorkspaceState()

    await act(async () => result.current.responses.sendMessage({ text: '  ', documents: [] }))

    expect(api.createSession).not.toHaveBeenCalled()
    expect(api.startedRequests).toEqual([])
  })

  it('user retries a reopened skill turn when regenerating, then its invocation is preserved', async () => {
    const invocation = {
      type: 'data-skill-invocation' as const,
      data: { skillId: 'project:review', name: 'review', arguments: 'src/chat.ts' }
    }
    const { api, result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => ({
        ...(await load(id)),
        messages: [
          { role: 'user', parts: [{ type: 'text', text: 'Review this file' }, invocation] },
          { role: 'assistant', parts: [{ type: 'text', text: 'Saved review' }] }
        ]
      })
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.session.transcript).not.toBeNull())

    act(() => result.current.responses.retryResponse())

    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    expect(api.startedRequests[0].userMessage.parts).toEqual([
      { type: 'text', text: 'Review this file' },
      invocation
    ])
  })

  it.each(['rename', 'delete'] as const)(
    'user changes a saved chat when $0 fails, then history remains and retry is possible',
    async (operation) => {
      const { api, result } = renderWorkspaceState((api) => {
        const load = api.sessions.load
        api.sessions.list = async () => {
          const { messages: _messages, ...summary } = await load('session-1')
          return [summary]
        }
        if (operation === 'rename') {
          api.sessions.rename = async () => {
            throw new Error('Storage unavailable')
          }
        } else {
          api.sessions.delete = async () => {
            throw new Error('Storage unavailable')
          }
        }
      })
      await waitFor(() => expect(result.current.conversations).toHaveLength(1))
      act(() => result.current.session.selectConversation('session-1'))
      await waitFor(() => expect(result.current.session.transcript).not.toBeNull())
      const chat = result.current.session.transcript

      await act(async () => {
        const change =
          operation === 'rename'
            ? result.current.renameConversation('session-1', 'New title')
            : result.current.deleteConversation('session-1')
        await expect(change).rejects.toThrow(
          operation === 'rename'
            ? 'Could not rename chat. Try again.'
            : 'Could not delete chat. Try again.'
        )
      })
      expect(result.current.conversations).toMatchObject([{ id: 'session-1', title: 'Saved chat' }])
      expect(result.current.session.transcript).toBe(chat)

      await act(async () => {
        if (operation === 'rename') {
          const { messages: _messages, ...summary } = await api.sessions.load('session-1')
          api.sessions.rename = async () => ({ ...summary, title: 'New title' })
          await result.current.renameConversation('session-1', 'New title')
        } else {
          api.sessions.delete = async () => {}
          await result.current.deleteConversation('session-1')
        }
      })
      const expectedHistory =
        operation === 'rename' ? [{ id: 'session-1', title: 'New title' }] : []
      expect(result.current.conversations.map(({ id, title }) => ({ id, title }))).toEqual(
        expectedHistory
      )
    }
  )

  it('user checks workspace state when initial lists are loading, then loading clears once both settle with one workspace fetch', async () => {
    const sessions = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['list']>>>()
    const workspaces = Promise.withResolvers<WorkspaceProject[]>()
    const listWorkspaces = vi.fn<WorkspacesAPI['list']>(() => workspaces.promise)
    const api = new FakeWorkspaceChatAPI()
    api.sessions.list = () => sessions.promise
    stubWindowApi({
      chat: api,
      preferences: api.preferences,
      sessions: api.sessions,
      workspaces: {
        addFromDialog: () => api.addProjectFromDialog(),
        list: listWorkspaces
      }
    })
    const { result } = renderHook(() => useChatWorkspaceState())
    expect(result.current.isLoadingConversations).toBe(true)
    expect(listWorkspaces).toHaveBeenCalledOnce()

    await act(async () => {
      sessions.resolve([])
      await sessions.promise
    })
    expect(result.current.isLoadingConversations).toBe(true)

    await act(async () => {
      workspaces.resolve([])
      await workspaces.promise
    })
    await waitFor(() => expect(result.current.isLoadingConversations).toBe(false))
    expect(listWorkspaces).toHaveBeenCalledOnce()
  })

  it('user keeps documents when regenerating, then the retry sends the original', async () => {
    const { api, result } = renderWorkspaceState((api) => {
      const loadSession = api.sessions.load
      api.sessions.load = async (sessionId) => ({
        ...(await loadSession(sessionId)),
        messages: [
          {
            role: 'user',
            parts: [{ type: 'document', name: 'index.ts', text: 'export {}' }]
          },
          { role: 'assistant', parts: [{ type: 'text', text: 'Saved answer' }] }
        ]
      })
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.session.transcript).not.toBeNull())

    act(() => {
      result.current.responses.retryResponse()
    })

    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    expect(api.startedRequests[0]).toMatchObject({
      sessionId: 'session-1',
      source: { kind: 'retry', runId: 'failed-run' },
      userMessage: {
        role: 'user',
        parts: [{ type: 'document', name: 'index.ts', text: 'export {}' }]
      }
    })
  })

  it('user sees tool traces as chips when opening a saved session, then they appear', async () => {
    const { result } = renderWorkspaceState((api) => {
      api.sessions.load = async () => ({
        id: 'session-1',
        title: 'Saved chat',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2,
        messages: [
          { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Read the file' }] },
          {
            role: 'assistant' as const,
            parts: [
              {
                type: 'tool-trace' as const,
                toolCallId: 'call-1',
                toolName: 'Read',
                input: { path: 'package.json' },
                state: 'output-available' as const,
                output: 'Read 1 line.'
              },
              { type: 'text' as const, text: 'Done' }
            ]
          }
        ]
      })
    })

    act(() => result.current.session.selectConversation('session-1'))

    await waitFor(() =>
      expect(result.current.transcriptMessages.at(-1)?.parts).toMatchObject([
        {
          type: 'dynamic-tool',
          toolCallId: 'call-1',
          toolName: 'Read',
          input: { path: 'package.json' },
          state: 'output-available',
          output: 'Read 1 line.'
        },
        { type: 'text', text: 'Done' }
      ])
    )
  })

  it('user sees the effort reset when capabilities exclude it, then defaults are used', async () => {
    let resolveCapabilities: (capabilities: ModelReasoningCapabilities | null) => void
    const capabilities = new Promise<ModelReasoningCapabilities | null>((resolve) => {
      resolveCapabilities = resolve
    })
    const { result } = renderWorkspaceState((api) => {
      api.getCapabilities = () => capabilities
    })

    act(() => result.current.session.setThinkingEffort('high'))
    await act(async () => {
      resolveCapabilities({ selectableEfforts: ['low', 'medium'], defaultEffort: 'low' })
      await capabilities
    })

    expect(result.current.session.reasoningCapabilities).toEqual({
      selectableEfforts: ['low', 'medium'],
      defaultEffort: 'low'
    })
    expect(result.current.session.thinkingEffort).toBe('low')
  })

  it('user can still send when capabilities fail to load, then the default is used', async () => {
    const { api, result } = renderWorkspaceState((api) => {
      api.getCapabilities = async () => {
        throw new Error('offline')
      }
    })

    await waitFor(() => expect(result.current.session.reasoningCapabilities).toBeNull())

    act(() => void result.current.responses.sendMessage({ text: 'Hello', documents: [] }))
    await waitFor(() => expect(api.startedRequests[0]?.thinkingEffort).toBe('default'))
  })

  it('user sends after stopping when cancellation is still settling, then the draft remains unsent until acknowledgement', async () => {
    let acknowledge!: () => void
    const pending = new Promise<void>((resolve) => {
      acknowledge = resolve
    })
    const { api, result } = renderWorkspaceState((api) => {
      api.abortTurn = () => pending
    })
    act(() => void result.current.responses.sendMessage({ text: 'First', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => {
      const requestId = api.startedRequests[0].requestId
      api.emit({ type: 'chunk', requestId, chunk: { type: 'start', messageId: 'partial-answer' } })
      api.emit({ type: 'chunk', requestId, chunk: { type: 'text-start', id: 'partial-text' } })
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'text-delta', id: 'partial-text', delta: 'Partial answer' }
      })
      api.emit({ type: 'chunk', requestId, chunk: { type: 'text-end', id: 'partial-text' } })
    })
    await waitFor(() => expect(result.current.transcriptMessages.at(-1)?.role).toBe('assistant'))
    act(() => result.current.responses.stopResponse())
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.responses.response.status).toBe('settling')
    expect(result.current.responses.composerMode).toBe('disabled')
    expect(result.current.responses.isTurnActive).toBe(true)
    await act(async () => {
      expect(
        await result.current.responses.sendMessage({ text: 'Keep draft', documents: [] })
      ).toBe(false)
    })
    expect(api.startedRequests).toHaveLength(1)
    await act(async () => {
      acknowledge()
      await pending
    })
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    expect(result.current.transcriptMessages.at(-1)?.metadata?.completionState).toBe('stopped')
    expect(result.current.responses.composerMode).toBe('send')
    await act(async () => {
      expect(
        await result.current.responses.sendMessage({ text: 'Keep draft', documents: [] })
      ).toBe(true)
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(2))
  })

  it('user starts a new session when no chat is selected, then the message uses it', async () => {
    const { api, result } = renderWorkspaceState()

    act(() => void result.current.responses.sendMessage({ text: 'Hello', documents: [] }))

    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    expect(api.createSession).toHaveBeenCalledOnce()
    expect(api.createSession).toHaveBeenCalledWith({
      title: 'New chat',
      sandboxMode: 'workspace-write',
      approvalMode: 'ask'
    })
    expect(api.startedRequests[0]?.sessionId).toBe('session-new')
  })

  it('user binds a pending project when sending the first message, then it activates', async () => {
    const { api, result } = renderWorkspaceState((api) => {
      api.workspaceProjects = [
        {
          id: 'project-default',
          name: 'Default workspace',
          rootPath: '/projects/default',
          isDefault: true,
          available: true
        }
      ]
    })

    await waitFor(() => expect(result.current.session.activeProject?.id).toBe('project-default'))

    await act(async () => result.current.session.addProjectToNewChat())
    expect(result.current.session.pendingProject).toMatchObject({
      id: 'project-1',
      name: 'Project one'
    })
    expect(result.current.session.projects).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'project-1' })])
    )

    act(() => void result.current.responses.sendMessage({ text: 'Hello', documents: [] }))

    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    expect(api.createSession).toHaveBeenCalledWith({
      title: 'New chat',
      projectId: 'project-1',
      sandboxMode: 'workspace-write',
      approvalMode: 'ask'
    })
    expect(result.current.session.pendingProject).toMatchObject({ id: 'project-default' })
    expect(result.current.session.activeProject).toMatchObject({
      id: 'project-1',
      name: 'Project one',
      rootPath: '/projects/one'
    })
  })

  it('user sees its workspace restored when reopening a chat, then the project matches', async () => {
    const { result } = renderWorkspaceState((api) => {
      api.sessions.load = async () => ({
        id: 'session-1',
        title: 'Saved chat',
        projectId: 'project-1',
        cwd: '/projects/one',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2,
        messages: []
      })
    })

    act(() => result.current.session.selectConversation('session-1'))

    await waitFor(() =>
      expect(result.current.session.activeProject).toMatchObject({
        id: 'project-1',
        name: 'one',
        rootPath: '/projects/one'
      })
    )
  })

  it('user sees independent responses when starting a new chat, then each ends alone', async () => {
    const sessionIds = ['session-one', 'session-two']
    const { api, result } = renderWorkspaceState((api) => {
      api.createSession.mockImplementation(async () => ({
        id: sessionIds.shift() ?? 'unexpected-session',
        title: 'New chat',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 1,
        lastActivityAt: 1
      }))
    })

    act(() => void result.current.responses.sendMessage({ text: 'First message', documents: [] }))
    await waitFor(() =>
      expect(result.current.responses.respondingConversationIds).toEqual(new Set(['session-one']))
    )

    act(() => result.current.session.startNewChat())
    act(() => void result.current.responses.sendMessage({ text: 'Second message', documents: [] }))

    await waitFor(() =>
      expect(result.current.responses.respondingConversationIds).toEqual(
        new Set(['session-one', 'session-two'])
      )
    )

    api.emit({ type: 'finish', requestId: api.startedRequests[0].requestId })

    await waitFor(() =>
      expect(result.current.responses.respondingConversationIds).toEqual(new Set(['session-two']))
    )
  })

  it('user sees a stable sidebar when streaming starts, then no extra work runs per stream tick', async () => {
    const { api, result } = renderWorkspaceState()

    act(() => void result.current.responses.sendMessage({ text: 'Hello', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    const respondingConversationIds = result.current.responses.respondingConversationIds

    act(() => {
      api.emit({
        type: 'chunk',
        requestId: api.startedRequests[0].requestId,
        chunk: { type: 'text-start', id: 'part-1' }
      })
    })

    await waitFor(() => expect(result.current.responses.response.status).toBe('streaming'))
    expect(result.current.responses.isTurnActive).toBe(true)
    expect(result.current.responses.composerMode).toBe('stop')
    expect(result.current.responses.respondingConversationIds).toBe(respondingConversationIds)
  })

  it('user sees rapid text batched when updates outpace the throttle, then it commits', async () => {
    vi.useFakeTimers()
    const { api, result } = renderWorkspaceState()

    act(() => void result.current.responses.sendMessage({ text: 'Hello', documents: [] }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    const initialRequestId = api.startedRequests[0]?.requestId
    if (!initialRequestId) throw new Error('Sending a message must start a request.')
    const source = result.current.session.transcript
    if (!source) throw new Error('Sending a message must create an active chat.')
    act(() => api.emit({ type: 'finish', requestId: initialRequestId }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    const { result: transcript } = renderHook(() =>
      useConversationTranscript(source, { throttleMs: 50 })
    )
    act(() => void result.current.responses.sendMessage({ text: 'Hello again', documents: [] }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    const requestId = api.startedRequests[1]?.requestId
    if (!requestId) throw new Error('Sending another message must start a request.')

    act(() => {
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'text-start', id: 'part-1' }
      })
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'text-delta', id: 'part-1', delta: 'rapid ' }
      })
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'text-delta', id: 'part-1', delta: 'updates' }
      })
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(49)
    })
    expect(transcript.current.messages.at(-1)?.parts).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'rapid updates' })])
    )
    await act(async () => {
      api.emit({
        type: 'chunk',
        requestId,
        chunk: {
          type: 'data-tool-permission',
          id: 'approval-stream',
          data: {
            approvalId: '00000000-0000-4000-8000-000000000001',
            toolCallId: 'call-stream',
            toolName: 'Read',
            cwd: '/workspace',
            input: { path: 'file.ts' },
            reason: 'Review this request.',
            state: 'pending'
          }
        }
      })
    })
    expect(result.current.transcriptMessages.at(-1)?.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'data-tool-permission' })])
    )
    expect(transcript.current.messages.at(-1)?.parts).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'data-tool-permission' })])
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(transcript.current.messages.at(-1)?.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'rapid updates' })])
    )
  })

  it('user sees a provider error scoped to its chat, then it clears when resending', async () => {
    const { api, result } = renderWorkspaceState()

    act(() => void result.current.responses.sendMessage({ text: 'First message', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))

    const conversationId = result.current.session.activeConversation?.id
    if (!conversationId) throw new Error('Sending a message must create an active conversation.')
    api.emit({
      type: 'error',
      requestId: api.startedRequests[0].requestId,
      message: 'Offline'
    })

    await waitFor(() =>
      expect(result.current.responses.response).toMatchObject({
        status: 'error',
        conversationId,
        message: 'Offline'
      })
    )

    act(() => void result.current.responses.sendMessage({ text: 'Second message', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(2))
    expect(result.current.responses.response).toMatchObject({ conversationId })
    expect(result.current.responses.response.status).not.toBe('error')
  })

  it('user reopens a failed goal when no tools need reconciliation, then chat offers neither retry nor tool review', async () => {
    const { result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => ({
        ...(await load(id)),
        recovery: {
          runId: 'failed-goal',
          turnId: 'turn',
          status: 'failed',
          failure: { code: 'provider_error', message: 'Offline' },
          canRetry: false,
          retryVia: 'goals',
          blockedReason: 'Run this report from Goals.'
        }
      })
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.responses.response).toMatchObject({
        status: 'error',
        message: 'Run this report from Goals.'
      })
    )
    expect(result.current.responses.canRetry).toBe(false)
    expect(result.current.responses.toolRecovery).toBeUndefined()
  })

  it('user reopens a failed conversation when the turn fails again, then the failure kind stays named', async () => {
    const { api, result } = renderWorkspaceState()

    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.responses.response).toMatchObject({
        status: 'error',
        message: 'Offline',
        canRetry: true,
        failureCode: 'provider_error'
      })
    )

    act(() => void result.current.responses.sendMessage({ text: 'Again', documents: [] }))
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() =>
      api.emit({
        type: 'error',
        requestId: api.startedRequests[0].requestId,
        message: 'Offline again'
      })
    )
    // The refreshed recovery owns the terminal state and keeps the kind.
    await waitFor(() =>
      expect(result.current.responses.response).toMatchObject({
        status: 'error',
        failureCode: 'provider_error'
      })
    )
  })

  it('user sees the model selection return when reopening a chat, then effort returns', async () => {
    const savedProfile = {
      modelEntryId: 'ollama:qwen3',
      providerId: 'ollama',
      modelId: 'qwen3:8b',
      thinkingEffort: 'high' as const,
      configurationDigest: 'saved-configuration'
    }
    const { result } = renderWorkspaceState((api) => {
      api.sessions.list = async () => [
        {
          id: 'session-1',
          title: 'Saved chat',
          defaultProfile: savedProfile,
          createdAt: 1,
          updatedAt: 2,
          lastActivityAt: 2
        }
      ]
      api.sessions.load = async () => ({
        id: 'session-1',
        title: 'Saved chat',
        defaultProfile: savedProfile,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2,
        messages: []
      })
    })

    await waitFor(() => expect(result.current.conversations).toHaveLength(1))
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() => expect(result.current.session.selectedModelEntryId).toBe('ollama:qwen3'))

    act(() => result.current.session.startNewChat())
    act(() => result.current.session.selectConversation('session-1'))

    expect(result.current.session.selectedModelEntryId).toBe('ollama:qwen3')
    expect(result.current.session.thinkingEffort).toBe('high')
  })

  it('user sees the title update when a title is generated, then it appears', async () => {
    const { api, result } = renderWorkspaceState((api) => {
      api.sessions.list = async () => [
        {
          id: 'session-1',
          title: 'New chat',
          defaultProfile: null,
          createdAt: 1,
          updatedAt: 2,
          lastActivityAt: 2
        }
      ]
    })

    await waitFor(() => expect(result.current.conversations).toHaveLength(1))
    act(() => {
      api.emitTitleUpdated({ sessionId: 'session-1', title: 'Plan release notes' })
    })

    await waitFor(() =>
      expect(result.current.conversations).toMatchObject([
        { id: 'session-1', title: 'Plan release notes' }
      ])
    )
  })

  it('user streams a reply when active, then session and compaction slices stay referentially stable', async () => {
    const { api, result } = renderWorkspaceState()
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'Hello', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    const sessionBefore = result.current.session
    const compactionsBefore = result.current.compactions
    const requestId = api.startedRequests[0].requestId

    act(() => {
      api.emit({
        type: 'context-measurement',
        requestId,
        measurement: { policyId: 'unicode-heuristic-v1', estimatedInputTokens: 128 }
      })
      api.emit({ type: 'chunk', requestId, chunk: { type: 'text-start', id: 'p1' } })
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'text-delta', id: 'p1', delta: 'Hi' }
      })
    })

    await waitFor(() => expect(result.current.responses.response.status).toBe('streaming'))
    expect(result.current.session).toBe(sessionBefore)
    expect(result.current.compactions).toBe(compactionsBefore)
  })

  it('user opens a saved conversation when workspaces changed since launch, then the workspace list updates', async () => {
    const newProject: WorkspaceProject = {
      id: 'project-fresh',
      name: 'Fresh workspace',
      rootPath: '/projects/fresh',
      isDefault: false,
      available: true
    }
    const { api, result } = renderWorkspaceState((api) => {
      api.sessions.load = async () => ({
        id: 'session-1',
        title: 'Saved chat',
        projectId: 'project-fresh',
        cwd: '/projects/fresh',
        defaultProfile: null,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2,
        messages: []
      })
    })
    await waitFor(() => expect(result.current.session.projects).toEqual([]))

    api.workspaceProjects = [newProject]
    act(() => result.current.session.selectConversation('session-1'))

    await waitFor(() => expect(result.current.session.projects).toEqual([newProject]))
    expect(result.current.session.activeProject).toMatchObject({
      id: 'project-fresh',
      name: 'Fresh workspace'
    })
  })

  it('user sends a first turn when capabilities are known, then capabilities stay populated without flashing null', async () => {
    const caps: ModelReasoningCapabilities = {
      selectableEfforts: ['none', 'low', 'high'],
      defaultEffort: 'low'
    }
    const nextCaps = Promise.withResolvers<ModelReasoningCapabilities | null>()
    let calls = 0
    const { result } = renderWorkspaceState((api) => {
      api.getCapabilities = async () => {
        calls += 1
        return calls === 1 ? caps : nextCaps.promise
      }
    })
    await waitFor(() => expect(result.current.session.reasoningCapabilities).toEqual(caps))

    await act(async () => {
      await result.current.responses.sendMessage({ text: 'First turn', documents: [] })
    })
    expect(result.current.session.reasoningCapabilities).toEqual(caps)

    await act(async () => {
      nextCaps.resolve(caps)
      await nextCaps.promise
    })
    expect(result.current.session.reasoningCapabilities).toEqual(caps)
  })

  it('user edits a queued follow-up when a reply finishes, then dispatch holds until save commits the text', async () => {
    let addedId = ''
    const { api, result } = renderWorkspaceState((api) => {
      api.sessions.followUps = async (input) => {
        if (input.action === 'add') {
          addedId = input.id
          return [{ id: input.id, text: input.text }]
        }
        if (input.action === 'edit') return [{ id: input.id, text: input.text }]
        return addedId ? [{ id: addedId, text: 'Original task' }] : []
      }
    })
    await act(async () => {
      await result.current.responses.sendMessage({ text: 'First', documents: [] })
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    await act(async () => {
      await result.current.responses.followUps?.add('Original task')
    })
    act(() => result.current.responses.followUps?.edit(addedId))
    expect(result.current.responses.followUps?.editingId).toBe(addedId)

    act(() => api.emit({ type: 'finish', requestId: api.startedRequests[0].requestId }))
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    expect(api.startedRequests).toHaveLength(1)

    await act(async () => {
      await result.current.responses.followUps?.save(addedId, 'Updated task')
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(2))
    expect(api.startedRequests[1].userMessage.parts).toEqual([
      { type: 'text', text: 'Updated task' }
    ])
  })
})

describe('useChatWorkspaceState compaction', () => {
  it('user starts a summary when settled, then pending lasts until the durable outcome', async () => {
    const { api, result } = renderWorkspaceState()
    const pending = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['compact']>>>()
    api.compact.mockReturnValue(pending.promise)
    let started!: Promise<void>
    act(() => {
      started = result.current.compactions.startCompaction('session-new')
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.compact).toHaveBeenCalledWith({
      sessionId: 'session-new',
      requestId: expect.any(String)
    })
    expect(result.current.compactions.states.get('session-new')?.status === 'pending').toBe(true)
    expect(result.current.compactions.states.get('session-new')?.status).not.toBe('failed')

    await act(async () => {
      pending.resolve({ status: 'accepted', checkpointEventId: 'checkpoint-1' })
      await started
    })
    expect(result.current.compactions.states.get('session-new')).toEqual({ status: 'accepted' })
  })

  it('user cancels a summary when navigating away, then acknowledged cancellation permits sending and deletion', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['compact']>>>()
    const { api, result } = renderWorkspaceState((api) => {
      const load = api.sessions.load
      api.sessions.load = async (id) => ({ ...(await load(id)), recovery: null })
    })
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    api.compact.mockReturnValue(pending.promise)
    let started!: Promise<void>
    act(() => {
      started = result.current.compactions.startCompaction('session-1')
    })
    await act(async () => {
      expect(await result.current.responses.sendMessage({ text: 'Blocked', documents: [] })).toBe(
        false
      )
    })
    await act(async () => {
      await result.current.compactions.startCompaction('session-1')
      await result.current.deleteConversation('session-1').catch(() => {})
    })
    expect(api.compact).toHaveBeenCalledTimes(1)
    act(() => result.current.session.startNewChat())
    expect(result.current.compactions.states.get('session-1')?.status).toBe('pending')
    const compactingIds = result.current.compactions.compactingConversationIds
    expect(compactingIds).toEqual(new Set(['session-1']))
    const acknowledged = Promise.withResolvers<void>()
    api.cancelCompact.mockReturnValue(acknowledged.promise)
    let cancellation!: Promise<void>
    act(() => {
      cancellation = result.current.compactions.cancelCompaction('session-1')
    })
    await act(async () => {
      acknowledged.resolve()
      await cancellation
    })
    expect(result.current.compactions.states.get('session-1')?.status).toBe('pending')
    expect(result.current.compactions.compactingConversationIds).toBe(compactingIds)
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    await act(async () => {
      expect(
        await result.current.responses.sendMessage({ text: 'Still blocked', documents: [] })
      ).toBe(false)
      await expect(result.current.deleteConversation('session-1')).rejects.toThrow(
        'Could not delete chat. Try again.'
      )
    })
    await act(async () => {
      pending.resolve({ status: 'cancelled' })
      await started
    })
    expect(result.current.compactions.states.get('session-1')).toEqual({ status: 'cancelled' })
    expect(result.current.compactions.compactingConversationIds).toEqual(new Set())
    expect(api.cancelCompact).toHaveBeenCalledWith(api.compact.mock.calls[0][0])
    act(() => result.current.session.selectConversation('session-1'))
    await waitFor(() =>
      expect(result.current.session.activeSession?.conversationId).toBe('session-1')
    )
    await act(async () => {
      expect(await result.current.responses.sendMessage({ text: 'Allowed', documents: [] })).toBe(
        true
      )
    })
    await waitFor(() => expect(api.startedRequests).toHaveLength(1))
    act(() => api.emit({ type: 'finish', requestId: api.startedRequests[0].requestId }))
    await waitFor(() => expect(result.current.responses.response.status).toBe('idle'))
    await act(async () => {
      await result.current.deleteConversation('session-1')
    })
    expect(result.current.session.activeSession).toBeNull()
    expect(result.current.compactions.states.get('session-1')).toBeUndefined()
    expect(result.current.compactions.states.size).toBe(0)
    await act(async () => {
      await result.current.compactions.startCompaction('session-2')
    })
    expect(result.current.compactions.states.get('session-1')).toBeUndefined()
    expect(result.current.compactions.states.size).toBe(1)
  })

  it('user starts another summary when an earlier cancellation fails late, then the new summary stays free of warnings', async () => {
    const { api, result } = renderWorkspaceState()
    const first = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['compact']>>>()
    const next = Promise.withResolvers<Awaited<ReturnType<SessionsAPI['compact']>>>()
    const cancel = Promise.withResolvers<void>()
    api.compact.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    api.cancelCompact.mockReturnValueOnce(cancel.promise)

    let cancellation!: Promise<void>
    let retry!: Promise<void>
    await act(async () => {
      const started = result.current.compactions.startCompaction('session-1')
      cancellation = result.current.compactions.cancelCompaction('session-1')
      first.resolve({ status: 'cancelled' })
      await started
      retry = result.current.compactions.startCompaction('session-1')
      cancel.reject(new Error('Lost acknowledgement'))
      await cancellation
    })
    expect(result.current.compactions.states.get('session-1')).toEqual({
      status: 'pending',
      requestId: api.compact.mock.calls[1][0].requestId
    })
    await act(async () => {
      next.resolve({ status: 'accepted', checkpointEventId: 'checkpoint-2' })
      await retry
    })
    expect(result.current.compactions.states.get('session-1')).toEqual({ status: 'accepted' })
  })

  it('user retries after IPC rejection when summarizing, then the pending state clears', async () => {
    const { api, result } = renderWorkspaceState()
    api.compact.mockRejectedValueOnce(new Error('IPC unavailable'))
    await act(async () => {
      await result.current.compactions.startCompaction('session-new')
    })
    expect(result.current.compactions.states.get('session-new')).toEqual({
      status: 'failed',
      message:
        'Could not summarize this conversation. IPC unavailable Your messages remain intact. Use /compact to try again.'
    })
    await act(async () => {
      await result.current.compactions.startCompaction('session-new')
    })
    expect(result.current.compactions.states.get('session-new')?.status).toBe('accepted')
  })

  it('user sees an actionable message when a summary fails, then the conversation stays intact', async () => {
    const { api, result } = renderWorkspaceState()
    api.compact.mockResolvedValueOnce({
      status: 'failed',
      message: 'The model returned an empty summary. Try summarizing again.'
    })
    await act(async () => {
      await result.current.compactions.startCompaction('session-new')
    })
    expect(result.current.compactions.states.get('session-new')).toEqual({
      status: 'failed',
      message: 'The model returned an empty summary. Try summarizing again.'
    })
  })
})
