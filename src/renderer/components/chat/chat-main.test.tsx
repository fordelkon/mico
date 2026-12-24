import type {
  ModelReasoningCapabilities,
  ThinkingSelection,
  ToolPermissionData,
  TurnStreamEvent
} from '@mico/coding-agent/contracts'
import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import {
  type ChatActiveSessionSlice,
  type ChatCompactionsStore,
  type ChatResponseSlice,
  useChatWorkspaceState
} from '@renderer/hooks/chat'
import { createProviderLibraryFixture, stubWindowApi } from '@renderer/test/window-api'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { ProviderLibrary } from '@shared/data/schemas/provider'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { ChatAPI, ProvidersAPI, SessionsAPI, WindowControlsAPI } from '@shared/ipc/contracts'
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatMain } from './chat-main'

Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  value: () => undefined
})

function createSessionSlice(): ChatActiveSessionSlice {
  return {
    activeConversation: { id: 'conversation-1', title: 'New chat' },
    activeSession: null,
    transcript: null,
    permissionMode: 'default',
    setPermissionMode: vi.fn<ChatActiveSessionSlice['setPermissionMode']>(),
    thinkingEffort: 'medium',
    setThinkingEffort: vi.fn<(thinkingEffort: ThinkingSelection) => void>(),
    reasoningCapabilities: null,
    refreshCapabilities: vi.fn<ChatActiveSessionSlice['refreshCapabilities']>(),
    activationError: null,
    selectedModelEntryId: null,
    setSessionModelEntry: vi.fn<(modelEntryId: string) => Promise<void>>(),
    projects: [],
    pendingProject: null,
    activeProject: null,
    composerFocusKey: 1,
    refreshProjects: vi.fn<() => Promise<void>>(),
    addProjectToNewChat: vi.fn<() => Promise<void>>(),
    selectProjectForNewChat: vi.fn<(project: WorkspaceProject) => void>(),
    startNewChat: vi.fn<() => void>(),
    selectConversation:
      vi.fn<(conversationId: string, options?: { focusComposer?: boolean }) => void>()
  }
}

function createCompactions(): ChatCompactionsStore {
  return {
    states: new Map(),
    compactingConversationIds: new Set(),
    startCompaction: vi.fn<ChatCompactionsStore['startCompaction']>(),
    cancelCompaction: vi.fn<ChatCompactionsStore['cancelCompaction']>()
  }
}

function createResponseSlice(): ChatResponseSlice {
  return {
    response: {
      status: 'retrying',
      conversationId: 'conversation-1',
      attempt: 2,
      maxAttempts: 5,
      retryDelayMs: 2_000,
      startedAt: Date.now()
    },
    respondingConversationIds: new Set(['conversation-1']),
    isTurnActive: true,
    composerMode: 'stop',
    canRetry: false,
    sendMessage:
      vi.fn<(content: Parameters<ChatResponseSlice['sendMessage']>[0]) => Promise<boolean>>(),
    retryResponse: vi.fn<() => void>(),
    stopResponse: vi.fn<() => void>()
  }
}

const pendingPermission: ToolPermissionData = {
  approvalId: '00000000-0000-4000-8000-000000000001',
  toolCallId: 'bash-approval',
  toolName: 'Bash',
  cwd: '/workspace',
  input: { command: 'echo approval-demo' },
  reason: 'This command runs on your computer.',
  state: 'pending'
}

function approvalMessage(permissions: ToolPermissionData[]): MicoUIMessage {
  return {
    id: 'assistant-approval',
    role: 'assistant',
    parts: [
      ...[
        ...new Map(permissions.map((permission) => [permission.toolCallId, permission])).values()
      ].map((permission) => ({
        type: 'dynamic-tool' as const,
        toolName: permission.toolName,
        toolCallId: permission.toolCallId,
        state: 'input-available' as const,
        input: permission.input
      })),
      ...permissions.map((permission) => ({
        type: 'data-tool-permission' as const,
        data: permission
      }))
    ]
  }
}

async function createTranscriptDriver({ id, messages }: { id: string; messages: MicoUIMessage[] }) {
  const listeners = new Set<(event: TurnStreamEvent) => void>()
  let requestId = ''
  const chat: Pick<ChatAPI, 'startTurn' | 'abortTurn' | 'onTurnEvent'> = {
    startTurn: async (request) => {
      requestId = request.requestId
    },
    abortTurn: async () => {},
    onTurnEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  const sessions: Pick<SessionsAPI, 'create' | 'list' | 'onTitleUpdated'> = {
    create: async () => ({
      id,
      title: 'New chat',
      defaultProfile: null,
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1
    }),
    list: async () => [],
    onTitleUpdated: () => () => {}
  }
  stubWindowApi({
    ...window.api,
    chat: { ...window.api.chat, ...chat },
    sessions,
    workspaces: { list: async () => [] }
  })
  const { result } = renderHook(() => useChatWorkspaceState())
  await act(async () => {
    await result.current.responses.sendMessage({ text: 'Request', documents: [] })
  })
  await waitFor(() => expect(requestId).not.toBe(''))
  const emit = (chunk: Extract<TurnStreamEvent, { type: 'chunk' }>['chunk']): void => {
    for (const listener of listeners) listener({ type: 'chunk', requestId, chunk })
  }
  const publish = (updates: MicoUIMessage[]): void => {
    for (const message of updates) {
      for (const part of message.parts) {
        if (part.type === 'data-tool-permission') emit({ ...part, id: part.data.approvalId })
      }
    }
  }
  await act(async () => {
    emit({ type: 'start', messageId: 'assistant-approval' })
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.type === 'dynamic-tool' && part.state === 'input-available')
          emit({
            type: 'tool-input-available',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            input: part.input,
            dynamic: true
          })
      }
    }
    publish(messages)
  })
  const source = result.current.session.transcript
  if (!source) throw new Error('Sending a message must create a transcript source.')
  return { source, publish }
}

async function createTranscript(input: { id: string; messages: MicoUIMessage[] }) {
  return (await createTranscriptDriver(input)).source
}

function renderChatMain({
  compactions = createCompactions(),
  session = createSessionSlice(),
  responses = createResponseSlice()
}: {
  compactions?: ChatCompactionsStore
  session?: ChatActiveSessionSlice
  responses?: ChatResponseSlice
} = {}) {
  const view = render(
    <ProviderLibraryProvider>
      <ChatMain compactions={compactions} session={session} responses={responses} />
    </ProviderLibraryProvider>
  )
  return {
    ...view,
    rerenderChatMain: (next: {
      compactions?: ChatCompactionsStore
      session?: ChatActiveSessionSlice
      responses?: ChatResponseSlice
    }) =>
      view.rerender(
        <ProviderLibraryProvider>
          <ChatMain
            compactions={next.compactions ?? compactions}
            session={next.session ?? session}
            responses={next.responses ?? responses}
          />
        </ProviderLibraryProvider>
      )
  }
}

function idleResponses(overrides?: Partial<ChatResponseSlice>): ChatResponseSlice {
  return {
    ...createResponseSlice(),
    response: { status: 'idle' },
    isTurnActive: false,
    composerMode: 'send',
    ...overrides
  }
}

describe('ChatMain', () => {
  beforeEach(async () => {
    // These scenarios verify layout and approvals after the lazy transcript is available.
    await import('./conversation/chat-message-list')
    const unselected = createProviderLibraryFixture({ selectedModelId: null })
    const selected = createProviderLibraryFixture({ selectedModelId: 'ollama:qwen3' })
    stubWindowApi({
      chat: {
        getSkillCatalog: vi
          .fn<ChatAPI['getSkillCatalog']>()
          .mockResolvedValue({ skills: [], diagnostics: [] }),
        getCapabilities: vi
          .fn<() => Promise<ModelReasoningCapabilities | null>>()
          .mockResolvedValue(null)
      },
      providers: {
        getLibrary: vi
          .fn<ProvidersAPI['getLibrary']>()
          .mockResolvedValueOnce(unselected)
          .mockResolvedValue(selected),
        // The provider context flushes unsaved drafts on unmount; keep it a no-op here.
        saveLibrary: vi
          .fn<ProvidersAPI['saveLibrary']>()
          .mockImplementation(async (persisted: ProviderLibrary) => persisted)
      },
      windowControls: {
        onProviderDraftFlush: vi
          .fn<WindowControlsAPI['onProviderDraftFlush']>()
          .mockReturnValue(() => undefined)
      }
    })
  })

  it('user cancels an inline summary when pending, then sending waits for its outcome', async () => {
    const user = userEvent.setup()
    const compactions = createCompactions()
    compactions.states = new Map([
      ['conversation-1', { status: 'pending', requestId: 'summary-1' }]
    ])
    const session = {
      ...createSessionSlice(),
      transcript: await createTranscript({ id: 'summary-chat', messages: [] })
    }
    renderChatMain({
      compactions,
      session,
      responses: idleResponses({ composerMode: 'disabled' })
    })
    const transcript = await screen.findByLabelText('Messages')
    expect(within(transcript).getByRole('status')).toHaveTextContent('Summarizing conversation…')
    expect(screen.getByRole('textbox')).toBeDisabled()
    await user.click(within(transcript).getByRole('button', { name: 'Cancel summary' }))
    expect(compactions.cancelCompaction).toHaveBeenCalledWith('conversation-1')
    expect(within(transcript).getByRole('status')).toHaveTextContent('Summarizing conversation…')
  })

  it.each([
    { status: 'accepted' as const, text: 'Conversation summarized.', role: 'status' },
    { status: 'cancelled' as const, text: 'Summary cancelled.', role: 'status' },
    {
      status: 'failed' as const,
      message: 'Could not summarize this conversation. Use /compact to try again.',
      text: 'Use /compact to try again.',
      role: 'alert'
    },
    {
      status: 'pending' as const,
      requestId: 'summary-1',
      error: 'Could not confirm summary cancellation. Try Cancel summary again.',
      text: 'Try Cancel summary again.',
      role: 'alert'
    }
  ])(
    'user views summary outcome $status when active, then inline feedback is visible',
    async (state) => {
      const compactions = createCompactions()
      compactions.states = new Map([['conversation-1', state]])
      const session = {
        ...createSessionSlice(),
        transcript: await createTranscript({ id: 'summary-chat', messages: [] })
      }
      const { rerenderChatMain } = renderChatMain({
        compactions,
        session,
        responses: idleResponses()
      })
      const transcript = await screen.findByLabelText('Messages')
      expect(within(transcript).getByRole(state.role)).toHaveTextContent(state.text)
      rerenderChatMain({
        session: {
          ...session,
          activeConversation: { id: 'conversation-2', title: 'Other chat' },
          transcript: await createTranscript({ id: 'other-chat', messages: [] })
        }
      })
      expect(screen.queryByText(state.text, { exact: false })).not.toBeInTheDocument()
    }
  )

  it('user retries a failed summary when its notice offers retry, then the compaction owner starts a new request', async () => {
    const user = userEvent.setup()
    const compactions = createCompactions()
    compactions.states = new Map([
      [
        'conversation-1',
        {
          status: 'failed' as const,
          message: 'Could not summarize this conversation. Use /compact to try again.'
        }
      ]
    ])
    const session = {
      ...createSessionSlice(),
      transcript: await createTranscript({ id: 'summary-retry', messages: [] })
    }
    renderChatMain({ compactions, session, responses: idleResponses() })
    const transcript = await screen.findByLabelText('Messages')
    await user.click(within(transcript).getByRole('button', { name: 'Retry summary' }))
    expect(compactions.startCompaction).toHaveBeenCalledWith('conversation-1')
  })

  it('user retries a cancelled summary when idle, then the compaction owner starts a new request', async () => {
    const user = userEvent.setup()
    const compactions = createCompactions()
    compactions.states = new Map([['conversation-1', { status: 'cancelled' as const }]])
    const session = {
      ...createSessionSlice(),
      transcript: await createTranscript({ id: 'summary-cancel-retry', messages: [] })
    }
    renderChatMain({ compactions, session, responses: idleResponses() })
    const transcript = await screen.findByLabelText('Messages')
    await user.click(within(transcript).getByRole('button', { name: 'Retry' }))
    expect(compactions.startCompaction).toHaveBeenCalledWith('conversation-1')
  })

  it('user sees retry disabled when a response is still active, then the failed summary stays visible', async () => {
    const compactions = createCompactions()
    compactions.states = new Map([
      [
        'conversation-1',
        { status: 'failed' as const, message: 'Could not summarize this conversation.' }
      ]
    ])
    const session = {
      ...createSessionSlice(),
      transcript: await createTranscript({ id: 'summary-retry-busy', messages: [] })
    }
    renderChatMain({
      compactions,
      session,
      responses: {
        ...createResponseSlice(),
        response: { status: 'streaming', conversationId: 'conversation-1' }
      }
    })
    const transcript = await screen.findByLabelText('Messages')
    expect(within(transcript).getByRole('button', { name: 'Retry summary' })).toBeDisabled()
    expect(within(transcript).getByRole('alert')).toBeVisible()
  })

  it.each([
    {
      label: 'failed',
      role: 'alert' as const,
      state: {
        status: 'failed' as const,
        message: 'Could not summarize this conversation. Use /compact to try again.'
      }
    },
    {
      label: 'settled',
      role: 'status' as const,
      state: { status: 'accepted' as const }
    }
  ])(
    'user dismisses a $label summary notice when it persists, then it stays hidden until a new attempt',
    async ({ label, role, state }) => {
      const user = userEvent.setup()
      const compactions = createCompactions()
      compactions.states = new Map([['conversation-1', state]])
      const session = {
        ...createSessionSlice(),
        transcript: await createTranscript({ id: `summary-${label}`, messages: [] })
      }
      const { rerenderChatMain } = renderChatMain({
        compactions,
        session,
        responses: idleResponses()
      })
      const transcript = await screen.findByLabelText('Messages')
      await user.click(within(transcript).getByRole('button', { name: 'Dismiss' }))
      expect(within(transcript).queryByRole(role)).not.toBeInTheDocument()

      // The acknowledged outcome stays hidden while the owner keeps it published.
      rerenderChatMain({ compactions, session, responses: idleResponses() })
      expect(within(transcript).queryByRole(role)).not.toBeInTheDocument()

      // A new attempt has its own state and becomes visible again.
      compactions.states = new Map([
        ['conversation-1', { status: 'pending' as const, requestId: 'summary-2' }]
      ])
      rerenderChatMain({ compactions, session, responses: idleResponses() })
      expect(within(transcript).getByRole('status')).toHaveTextContent('Summarizing conversation…')
    }
  )

  it('user checks a measured request when it completes, then the budget and shortened results are explained', async () => {
    const session = createSessionSlice()
    session.transcript = await createTranscript({ id: 'conversation-1', messages: [] })
    renderChatMain({
      session,
      responses: idleResponses({
        contextMeasurement: {
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 1234,
          applicationInputBudgetTokens: 10_000,
          shortenedToolResults: 2
        }
      })
    })
    const user = userEvent.setup()
    const input = screen.getByRole('textbox')
    expect(screen.queryByText(/Approximate input:/)).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Context usage' })).toBeNull()
    await user.type(input, '/context{Enter}')
    const report = await screen.findByRole('region', { name: 'Context usage' })
    expect(report).toHaveTextContent('1,234 / 10,000 (12.3%)')
    expect(report).toHaveTextContent('2 tool results shortened')
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.click(within(report).getByRole('button', { name: /Context usage/ }))
    expect(report).not.toHaveTextContent('2 tool results shortened')
    await user.type(input, '/context{Enter}')
    expect(screen.getByRole('region', { name: 'Context usage' })).toHaveTextContent(
      '2 tool results shortened'
    )
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('region', { name: 'Context usage' })).toBeNull()
    expect(input).toHaveFocus()
  })

  it('user reviews a pending command when messages are visible, then approval controls stay outside the transcript', async () => {
    const session = createSessionSlice()
    session.transcript = await createTranscript({
      id: 'chat-approval',
      messages: [approvalMessage([pendingPermission])]
    })
    renderChatMain({ session })
    const approval = screen.getByRole('group', { name: 'Pending tool approval' })
    expect(await within(approval).findByRole('button', { name: 'Allow once' })).toBeVisible()
    const transcript = await screen.findByLabelText('Messages')
    expect(within(transcript).queryByRole('button', { name: 'Allow once' })).not.toBeInTheDocument()
    expect(within(transcript).queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument()
  })

  it('user answers one of two requests when decisions stream back, then only the next pending request remains', async () => {
    const nextPermission = {
      ...pendingPermission,
      approvalId: '00000000-0000-4000-8000-000000000002',
      toolCallId: 'bash-next',
      input: { command: 'echo next-demo' }
    }
    const chat = await createTranscriptDriver({
      id: 'chat-queue',
      messages: [approvalMessage([pendingPermission, nextPermission])]
    })
    const session = { ...createSessionSlice(), transcript: chat.source }
    renderChatMain({ session })
    const approvalGroup = screen.getByRole('group', { name: 'Pending tool approval' })
    const approvalCounter = within(approvalGroup).getByText('1 of 2')
    expect(approvalCounter).toBeVisible()
    expect(approvalCounter).not.toHaveAttribute('data-slot', 'badge')
    expect(await within(approvalGroup).findByLabelText('Command')).toHaveTextContent(
      'echo approval-demo'
    )
    await act(async () => {
      chat.publish([
        approvalMessage([
          pendingPermission,
          nextPermission,
          { ...pendingPermission, state: 'approved' }
        ])
      ])
    })
    const remainingGroup = screen.getByRole('group', { name: 'Pending tool approval' })
    expect(within(remainingGroup).queryByText('1 of 2')).toBeNull()
    expect(within(remainingGroup).getByLabelText('Command')).toHaveTextContent('echo next-demo')
    await act(async () => {
      chat.publish([
        approvalMessage([
          { ...pendingPermission, state: 'approved' },
          { ...nextPermission, state: 'denied' }
        ])
      ])
    })
    expect(screen.queryByRole('group', { name: 'Pending tool approval' })).not.toBeInTheDocument()
  })

  it('user changes conversations when approval is pending, then only the active turn can show the card', async () => {
    const session = {
      ...createSessionSlice(),
      transcript: await createTranscript({
        id: 'chat-switch',
        messages: [approvalMessage([pendingPermission])]
      })
    }
    const responses = createResponseSlice()
    const { rerenderChatMain } = renderChatMain({ session, responses })
    expect(screen.getByRole('group', { name: 'Pending tool approval' })).toBeVisible()
    rerenderChatMain({
      session: {
        ...session,
        activeConversation: { id: 'conversation-2', title: 'Other chat' },
        transcript: await createTranscript({ id: 'chat-other', messages: [] })
      }
    })
    expect(screen.queryByRole('group', { name: 'Pending tool approval' })).not.toBeInTheDocument()
    rerenderChatMain({ session, responses: idleResponses() })
    expect(screen.queryByRole('group', { name: 'Pending tool approval' })).not.toBeInTheDocument()
  })

  it('user opens a bound conversation when a workspace exists, then its entry appears once at the top', async () => {
    const user = userEvent.setup()
    const session = createSessionSlice()
    session.activeProject = {
      id: 'project-1',
      name: 'Project one',
      rootPath: '/projects/one',
      isDefault: false,
      available: true
    }
    renderChatMain({ session })
    const workspace = screen.getByRole('group', { name: 'Conversation workspace' })
    expect(
      within(workspace).getByRole('button', { name: 'Workspace: Project one (/projects/one)' })
    ).toBeVisible()
    expect(
      screen.getAllByRole('button', { name: 'Workspace: Project one (/projects/one)' })
    ).toHaveLength(1)
    await user.click(
      within(workspace).getByRole('button', { name: 'Workspace: Project one (/projects/one)' })
    )
    expect(screen.getByText('This workspace is set for the current conversation.')).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: 'Add workspace' })).not.toBeInTheDocument()
  })

  it('user cannot open a saved conversation when loading fails, then a retry instruction is visible', () => {
    const session = createSessionSlice()
    session.activationError = 'Could not open this conversation. Select it again to retry.'
    renderChatMain({ session })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not open this conversation. Select it again to retry.'
    )
  })

  it('user stores the chosen model when picking it from the composer, then it persists', async () => {
    const user = userEvent.setup()
    const session = createSessionSlice()

    renderChatMain({ session, responses: idleResponses() })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Select model' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Select model' }))
    await user.click(screen.getByRole('option', { name: 'Qwen 3 8B' }))

    await waitFor(() => expect(session.setSessionModelEntry).toHaveBeenCalledWith('ollama:qwen3'))
  })

  it('user moves from empty new chat to an active conversation when navigating, then the composer stays mounted', async () => {
    const emptySession: ChatActiveSessionSlice = {
      ...createSessionSlice(),
      activeConversation: null,
      activeProject: {
        id: 'project-1',
        name: 'Project one',
        rootPath: '/projects/one',
        isDefault: true,
        available: true
      }
    }
    const activeSession: ChatActiveSessionSlice = {
      ...emptySession,
      activeConversation: { id: 'conversation-1', title: 'First chat' },
      transcript: await createTranscript({ id: 'stable-composer', messages: [] })
    }
    const { rerenderChatMain } = renderChatMain({
      session: emptySession,
      responses: idleResponses()
    })
    const textareaBefore = screen.getByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(window.api.chat.getSkillCatalog).toHaveBeenCalledTimes(1))

    rerenderChatMain({ session: activeSession })
    const textareaAfter = screen.getByRole('textbox', { name: 'Message' })
    expect(textareaAfter).toBe(textareaBefore)
    expect(window.api.chat.getSkillCatalog).toHaveBeenCalledTimes(1)
  })

  it('user sees a steering error when steering fails, then a destructive alert offers dismiss or status check inside the bottom dock', async () => {
    const user = userEvent.setup()
    const dismiss = vi.fn<() => void>()
    const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const baseResponses = createResponseSlice()

    const { container, rerenderChatMain } = renderChatMain({
      responses: {
        ...baseResponses,
        steering: {
          receipts: [],
          error: 'Could not confirm correction delivery.',
          refresh,
          dismiss
        }
      }
    })

    const dock = container.querySelector('.chat-bottom-dock')
    expect(dock).not.toBeNull()
    const alert = screen.getByRole('alert')
    expect(dock?.contains(alert)).toBe(true)
    expect(alert).toHaveAttribute('data-slot', 'alert')
    expect(alert).toHaveAttribute('data-variant', 'destructive')
    expect(alert).toHaveTextContent('Could not confirm correction delivery.')

    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }))
    expect(dismiss).toHaveBeenCalledOnce()

    rerenderChatMain({
      responses: {
        ...baseResponses,
        steering: {
          receipts: [],
          error: 'Correction status unknown.',
          refresh
        }
      }
    })

    const retryAlert = screen.getByRole('alert')
    await user.click(within(retryAlert).getByRole('button', { name: 'Check status' }))
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('user views and controls queued follow-ups when messages are waiting, then count, items, pause, and remove work inside the dock', async () => {
    const user = userEvent.setup()
    const setPaused = vi.fn<(paused: boolean) => void>()
    const remove = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined)
    const { container } = renderChatMain({
      responses: {
        ...createResponseSlice(),
        followUps: {
          items: [
            { id: 'fu-1', text: 'First follow-up' },
            { id: 'fu-2', text: 'Second follow-up' }
          ],
          paused: false,
          busy: false,
          add: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
          edit: vi.fn<() => void>(),
          save: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
          remove,
          swap: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
          setPaused,
          refresh: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
        }
      }
    })

    const dock = container.querySelector('.chat-bottom-dock')
    const queue = screen.getByRole('region', { name: 'Follow-up queue' })
    expect(dock?.contains(queue)).toBe(true)
    expect(within(queue).getByRole('status')).toHaveTextContent('Up next2')
    expect(within(queue).getByText('First follow-up')).toBeVisible()
    expect(within(queue).getByText('Second follow-up')).toBeVisible()

    await user.click(within(queue).getByRole('button', { name: 'Pause queue' }))
    expect(setPaused).toHaveBeenCalledWith(true)

    await user.click(within(queue).getByRole('button', { name: 'Remove message 2' }))
    expect(remove).toHaveBeenCalledWith('fu-2')
  })
})
