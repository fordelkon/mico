import type {
  ModelReasoningCapabilities,
  ThinkingSelection,
  ToolPermissionData,
  TurnStreamEvent
} from '@mico/protocol'
import { Sidebar, SidebarProvider, SidebarTrigger, TooltipProvider } from '@mico/ui'
import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import {
  type ChatActiveSessionSlice,
  type ChatCompactionsStore,
  type ChatResponseSlice,
  useChatWorkspaceState
} from '@renderer/hooks/chat'
import {
  applySubagentEvent,
  resetSubagentStoreForTests,
  resetTerminalStoreForTests,
  resetWorkspaceStoreForTests
} from '@renderer/stores'
import { createProviderLibraryFixture, stubWindowApi } from '@renderer/test/window-api'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { ProviderLibrary } from '@shared/data/schemas/provider'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type {
  AgentsAPI,
  ChatAPI,
  ProvidersAPI,
  SessionsAPI,
  TerminalAPI,
  WindowControlsAPI,
  WorkspacesAPI
} from '@shared/ipc/contracts'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatMain } from './chat-main'
import {
  PREFERRED_EDITOR_STORAGE_KEY,
  PREFERRED_TERMINAL_STORAGE_KEY
} from './workspace-dock/external-app-menu'

Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  value: () => undefined
})

function createSessionSlice(): ChatActiveSessionSlice {
  return {
    activeConversation: { id: 'conversation-1', title: 'New chat' },
    activeSession: null,
    transcript: null,
    sandboxMode: 'workspace-write',
    approvalMode: 'ask',
    setExecutionModes: vi.fn<ChatActiveSessionSlice['setExecutionModes']>(),
    thinkingEffort: 'medium',
    setThinkingEffort: vi.fn<(thinkingEffort: ThinkingSelection) => void>(),
    reasoningCapabilities: null,
    refreshCapabilities: vi.fn<ChatActiveSessionSlice['refreshCapabilities']>(),
    activationError: null,
    pendingConversationId: null,
    failedConversationId: null,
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
        if (part.type === 'dynamic-tool' && part.state === 'output-available') {
          emit({
            type: 'tool-input-available',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            input: part.input,
            dynamic: true
          })
          emit({
            type: 'tool-output-available',
            toolCallId: part.toolCallId,
            output: part.output,
            dynamic: true
          })
        }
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

interface ViewportMediaController {
  readonly setWidth: (nextWidth: number) => void
  readonly restore: () => void
}

function stubViewportWidth(initialWidth: number): ViewportMediaController {
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia')
  const originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  let currentWidth = initialWidth
  const listenersByQuery = new Map<string, Set<EventListenerOrEventListenerObject>>()

  const evaluateQuery = (query: string): boolean => {
    const maxWidthMatch = /^\(max-width:\s*([\d.]+)px\)$/.exec(query)
    if (!maxWidthMatch) return false
    return currentWidth <= Number(maxWidthMatch[1])
  }

  const getListeners = (query: string): Set<EventListenerOrEventListenerObject> => {
    let set = listenersByQuery.get(query)
    if (!set) {
      set = new Set()
      listenersByQuery.set(query, set)
    }
    return set
  }

  // Viewport media queries are external to jsdom; drive max-width breakpoints deterministically.
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: currentWidth,
    writable: true
  })

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string): MediaQueryList => {
      const queryListeners = getListeners(query)
      return {
        get matches() {
          return evaluateQuery(query)
        },
        media: query,
        onchange: null,
        addEventListener: (_type, listener) => {
          if (listener) queryListeners.add(listener)
        },
        removeEventListener: (_type, listener) => {
          if (listener) queryListeners.delete(listener)
        },
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false
      }
    },
    writable: true
  })

  return {
    setWidth: (nextWidth: number): void => {
      currentWidth = nextWidth
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: currentWidth,
        writable: true
      })
      for (const listeners of listenersByQuery.values()) {
        const changeEvent = new Event('change')
        for (const listener of listeners) {
          if ('handleEvent' in listener) {
            listener.handleEvent(changeEvent)
          } else {
            listener(changeEvent)
          }
        }
      }
    },
    restore: (): void => {
      if (originalMatchMedia) {
        Object.defineProperty(window, 'matchMedia', originalMatchMedia)
      }
      if (originalInnerWidth) {
        Object.defineProperty(window, 'innerWidth', originalInnerWidth)
      }
    }
  }
}

describe('ChatMain', () => {
  let activeViewportStub: ViewportMediaController | null = null

  afterEach(() => {
    cleanup()
    resetSubagentStoreForTests()
    resetTerminalStoreForTests()
    resetWorkspaceStoreForTests()
    activeViewportStub?.restore()
    activeViewportStub = null
    window.localStorage.removeItem(PREFERRED_TERMINAL_STORAGE_KEY)
    window.localStorage.removeItem(PREFERRED_EDITOR_STORAGE_KEY)
  })

  beforeEach(async () => {
    resetSubagentStoreForTests()
    resetTerminalStoreForTests()
    resetWorkspaceStoreForTests()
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

  it('user retries when a chat fails to open, then the original target is requested', async () => {
    const user = userEvent.setup()
    const session = createSessionSlice()
    const { rerenderChatMain } = renderChatMain({
      session: { ...session, pendingConversationId: 'other' },
      responses: idleResponses()
    })
    expect(screen.getByText('Opening conversation…')).toBeVisible()
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull()
    rerenderChatMain({
      session: {
        ...session,
        activationError: 'Unable to open chat.',
        failedConversationId: 'other'
      }
    })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(session.selectConversation).toHaveBeenCalledExactlyOnceWith('other')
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

  it('user opens the unified workspace dock when clicking Context or pressing shortcut, then chrome stays seamless and restores focus', async () => {
    const user = userEvent.setup()
    const session = createSessionSlice()
    session.transcript = await createTranscript({ id: 'conversation-1', messages: [] })
    const contextProjections = vi.fn<SessionsAPI['contextProjections']>().mockResolvedValue({
      sessionId: '00000000-0000-4000-8000-000000000001',
      diagnostics: {
        cancelledRuns: 0,
        checkpoints: 0,
        compactionNotices: 0,
        failedRuns: 0,
        interruptedRuns: 0,
        modelSteps: 1,
        recent: [],
        runs: 1,
        sessionId: '00000000-0000-4000-8000-000000000001',
        toolCalls: 0,
        toolFailures: 0,
        toolSuccesses: 0,
        turns: 1,
        updatesApplied: 0,
        updatesReceived: 0
      },
      steps: [
        {
          runId: 'run-1',
          turnOrdinal: 1,
          attempt: 1,
          stepIndex: 1,
          createdAt: 1_700_000_000_000,
          runStatus: 'completed',
          userPromptPreview: 'Inspect docked context',
          modelId: 'claude-sonnet-4-5',
          providerId: 'anthropic',
          estimatedInputTokens: 8_200,
          applicationInputBudgetTokens: 10_000,
          contextWindow: 128_000,
          maxTokens: 4_096,
          breakdown: {
            systemAndTools: 3_000,
            workspaceGuidance: 1_200,
            skillsAndMcpCatalog: 0,
            recalledMemory: 0,
            conversationText: 4_000,
            toolObservations: 0,
            reasoning: 0
          },
          blockCount: 1,
          toolCount: 0,
          shortenedToolResults: 0,
          archivedToolInputs: 0,
          snippedCount: 0,
          foldedCount: 0,
          reclaimedObservationTokens: 0,
          cacheStableBlocks: 1,
          firstDivergenceIndex: null,
          hasRuntimeMeter: false,
          reportedInputTokens: 8_000,
          reportedOutputTokens: 200,
          reportedCachedInputTokens: 4_000,
          reportedCacheWriteTokens: 0,
          reportedReasoningTokens: null,
          reportedTotalTokens: 8_200,
          toolCallCount: 0,
          hasDetail: true
        }
      ]
    })
    const contextProjectionDetail = vi
      .fn<SessionsAPI['contextProjectionDetail']>()
      .mockResolvedValue({
        schemaVersion: 1,
        runId: 'run-1',
        turnOrdinal: 1,
        attempt: 1,
        stepIndex: 1,
        createdAt: 1_700_000_000_000,
        modelId: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        userPromptPreview: 'Inspect docked context',
        measurement: {
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 8_200,
          applicationInputBudgetTokens: 10_000,
          contextWindow: 128_000
        },
        pipeline: {
          promptPreset: 'standard',
          taskPhase: 'focused_execution',
          cacheRetention: 'short',
          toolChoice: 'auto',
          toolsAllowed: true,
          toolsPinnedForCache: false,
          toolCount: 0,
          thinkingEffort: 'medium',
          idleTtlExpired: false,
          midTurnSnipEnabled: false,
          snippedCount: 0,
          foldedCount: 0,
          shortenedToolResults: 0,
          archivedToolInputs: 0,
          reclaimedObservationTokens: 0,
          calibrationFactor: 1,
          calibrationSamples: 1,
          firstDivergenceIndex: null,
          toolsDigestChanged: false,
          prefixCacheStableBlocks: 1
        },
        decisions: [],
        tools: [],
        blocks: [
          {
            index: 0,
            role: 'system',
            ring: 'ring1_system',
            source: 'system_prompt',
            bucket: 'systemAndTools',
            label: 'System prompt (standard)',
            estimatedTokens: 3_000,
            rawBytes: 12_000,
            projectedBytes: 12_000,
            cacheStatus: 'cached_prefix',
            transforms: [],
            parts: [
              {
                type: 'text',
                text: 'You are Mico.',
                rawBytes: 13,
                projectedBytes: 13,
                estimatedTokens: 4,
                transforms: []
              }
            ]
          }
        ]
      })
    const planState = vi.fn<SessionsAPI['planState']>().mockResolvedValue({
      sessionId: '00000000-0000-4000-8000-000000000001',
      taskGraph: { graphRevision: 0, nodes: [] },
      taskProgress: null,
      constraints: [],
      folds: [],
      taint: { privateDataRead: false, untrustedExternalIngested: false }
    })
    stubWindowApi({
      ...window.api,
      windowControls: {
        ...window.api.windowControls,
        platform: 'linux'
      },
      sessions: {
        ...window.api.sessions,
        contextProjections,
        contextProjectionDetail,
        planState
      }
    })

    renderChatMain({
      session,
      responses: idleResponses({
        contextMeasurement: {
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 8_200,
          applicationInputBudgetTokens: 10_000
        }
      })
    })

    const header = screen.getByRole('group', { name: 'Conversation workspace' })
    const changesLauncher = within(header).getByRole('button', { name: 'Changes' })
    const agentsLauncher = within(header).getByRole('button', { name: 'Agents' })
    const contextLauncher = within(header).getByRole('button', { name: 'Context 82%' })
    const planLauncher = within(header).getByRole('button', { name: 'Plan' })
    expect(changesLauncher).toBeVisible()
    expect(agentsLauncher).toBeVisible()
    expect(contextLauncher).toHaveTextContent('82%')
    expect(planLauncher).toBeVisible()
    expect(header.textContent).not.toContain('·')

    await user.click(contextLauncher)

    // Alma-faithful handoff: top-right icon strip hides cleanly once the docked right sidebar takes over.
    expect(within(header).queryByRole('button', { name: 'Context 82%' })).not.toBeInTheDocument()
    expect(within(header).queryByRole('button', { name: 'Changes' })).not.toBeInTheDocument()
    expect(within(header).queryByRole('button', { name: 'Agents' })).not.toBeInTheDocument()
    expect(within(header).queryByRole('button', { name: 'Plan' })).not.toBeInTheDocument()

    const dock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    expect(await within(dock).findByText('Message 1 / Step 1')).toBeVisible()
    expect(within(dock).getByText('System prompt (standard)')).toBeVisible()
    expect(dock.textContent).not.toContain('·')

    // Interacting with the transcript and composer does not dismiss the docked workspace inspector.
    const transcript = await screen.findByLabelText('Messages')
    await user.click(transcript)
    const composerInput = screen.getByRole('textbox', { name: 'Message' })
    await user.type(composerInput, 'Still reading')
    expect(screen.getByRole('complementary', { name: 'Workspace inspector' })).toBeVisible()

    // Switching tabs inside the dock works across Changes, Plan, and Context.
    const tablist = within(dock).getByRole('tablist', { name: 'Workspace panels' })
    await user.click(within(tablist).getByRole('tab', { name: /^Changes/ }))
    expect(within(dock).getByText('No file changes in this chat yet')).toBeVisible()
    await user.click(within(tablist).getByRole('tab', { name: /^Plan/ }))
    expect(await within(dock).findByText('No active plan yet')).toBeVisible()
    await user.click(within(tablist).getByRole('tab', { name: /^Context/ }))
    expect(await within(dock).findByText('Message 1 / Step 1')).toBeVisible()

    // Closing remounts the icon strip and restores focus directly to the Context button that opened the dock.
    await user.click(within(dock).getByRole('button', { name: 'Close workspace panel' }))
    expect(
      screen.queryByRole('complementary', { name: 'Workspace inspector' })
    ).not.toBeInTheDocument()
    const restoredContextButton = within(header).getByRole('button', { name: 'Context 82%' })
    expect(restoredContextButton).toHaveFocus()

    // Ctrl+Alt+B toggles the workspace dock open and closed on non-macOS platforms.
    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true, altKey: true })
    expect(screen.getByRole('complementary', { name: 'Workspace inspector' })).toBeVisible()
    expect(within(header).queryByRole('button', { name: 'Changes' })).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true, altKey: true })
    expect(
      screen.queryByRole('complementary', { name: 'Workspace inspector' })
    ).not.toBeInTheDocument()
    expect(within(header).getByRole('button', { name: 'Changes' })).toBeVisible()

    // Ctrl+Alt+A opens Agents even when no subagents exist yet and restores focus on toggle close.
    fireEvent.keyDown(window, { key: 'a', code: 'KeyA', ctrlKey: true, altKey: true })
    const agentsDock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    expect(within(agentsDock).getByRole('tab', { name: 'Agents' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(within(agentsDock).getByText('No subagents in this session')).toBeVisible()
    fireEvent.keyDown(window, { key: 'a', code: 'KeyA', ctrlKey: true, altKey: true })
    expect(
      screen.queryByRole('complementary', { name: 'Workspace inspector' })
    ).not.toBeInTheDocument()
    expect(within(header).getByRole('button', { name: 'Agents' })).toHaveFocus()
  })

  it('user opens in-app Terminal, external handoff, and Plan when a workspace is bound, then preferences and focus restore', async () => {
    const user = userEvent.setup()
    const listExternalApps = vi.fn<WorkspacesAPI['listExternalApps']>().mockResolvedValue({
      apps: [
        { id: 'terminal', name: 'Terminal', category: 'terminal' },
        { id: 'ghostty', name: 'Ghostty', category: 'terminal' },
        { id: 'cursor', name: 'Cursor', category: 'editor' },
        { id: 'vscode', name: 'VS Code', category: 'editor' },
        { id: 'file-manager', name: 'Finder', category: 'file-manager' }
      ]
    })
    const openExternal = vi.fn<WorkspacesAPI['openExternal']>().mockResolvedValue(undefined)
    const listTerminals = vi.fn<TerminalAPI['list']>().mockResolvedValue({ sessions: [] })
    const createTerminal = vi.fn<TerminalAPI['create']>().mockResolvedValue({
      session: {
        id: 'term-1',
        projectId: 'project-1',
        name: 'Terminal 1',
        status: 'connected',
        exitCode: null,
        createdAt: 1_700_000_000_000
      },
      scrollback: ''
    })
    const planState = vi.fn<SessionsAPI['planState']>().mockResolvedValue({
      sessionId: '00000000-0000-4000-8000-000000000001',
      taskGraph: { graphRevision: 0, nodes: [] },
      taskProgress: {
        goal: 'Ship top-right chrome',
        completed: ['Built external menu'],
        next: ['Verify shortcuts'],
        blockers: ['Waiting on CI']
      },
      constraints: [],
      folds: [],
      taint: { privateDataRead: false, untrustedExternalIngested: false }
    })

    const session = createSessionSlice()
    session.activeProject = {
      id: 'project-1',
      name: 'Project one',
      rootPath: '/projects/one',
      isDefault: false,
      available: true
    }
    session.transcript = await createTranscript({
      id: 'conversation-1',
      messages: [
        {
          id: 'assistant-progress',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolCallId: 'handoff-1',
              toolName: 'RecordTaskProgress',
              state: 'output-available',
              input: {
                goal: 'Ship top-right chrome',
                completed: ['Built external menu'],
                next: ['Verify shortcuts'],
                blockers: ['Waiting on CI']
              },
              output: JSON.stringify({
                goal: 'Ship top-right chrome',
                completed: ['Built external menu'],
                next: ['Verify shortcuts'],
                blockers: ['Waiting on CI']
              })
            }
          ]
        }
      ]
    })

    stubWindowApi({
      ...window.api,
      windowControls: {
        ...window.api.windowControls,
        platform: 'linux'
      },
      sessions: {
        ...window.api.sessions,
        planState
      },
      terminal: {
        list: listTerminals,
        create: createTerminal,
        attach: vi.fn<TerminalAPI['attach']>(),
        write: vi.fn<TerminalAPI['write']>().mockResolvedValue(undefined),
        resize: vi.fn<TerminalAPI['resize']>().mockResolvedValue(undefined),
        kill: vi.fn<TerminalAPI['kill']>().mockResolvedValue(undefined),
        restart: vi.fn<TerminalAPI['restart']>(),
        onEvent: vi.fn<TerminalAPI['onEvent']>().mockReturnValue(() => undefined)
      },
      workspaces: {
        ...window.api.workspaces,
        listExternalApps,
        openExternal
      }
    })

    renderChatMain({
      session,
      responses: idleResponses({
        contextMeasurement: {
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 4_200,
          applicationInputBudgetTokens: 10_000
        }
      })
    })

    const header = screen.getByRole('group', { name: 'Conversation workspace' })
    // Context below 70% stays icon-only without a percentage label.
    const contextButton = within(header).getByRole('button', { name: 'Context 42%' })
    expect(contextButton).not.toHaveTextContent('42%')
    expect(within(header).getByRole('button', { name: 'Files' })).toBeVisible()
    expect(within(header).getByRole('button', { name: 'Terminal' })).toBeVisible()

    // Open external handoff popover and select preferred terminal and editor.
    const externalTrigger = within(header).getByRole('button', {
      name: 'Open workspace externally'
    })
    await user.click(externalTrigger)
    const externalMenu = await screen.findByRole('group', { name: 'Open workspace externally' })
    expect(within(externalMenu).getByRole('button', { name: 'Reveal in Finder' })).toBeVisible()
    expect(within(externalMenu).getByRole('button', { name: 'Copy workspace path' })).toBeVisible()
    expect(externalMenu.textContent).not.toContain('·')

    await user.click(within(externalMenu).getByRole('button', { name: 'Ghostty' }))
    expect(openExternal).toHaveBeenCalledWith({ projectId: 'project-1', appId: 'ghostty' })
    expect(window.localStorage.getItem(PREFERRED_TERMINAL_STORAGE_KEY)).toBe('ghostty')

    await user.click(externalTrigger)
    const reopenedMenu = await screen.findByRole('group', { name: 'Open workspace externally' })
    await user.click(within(reopenedMenu).getByRole('button', { name: 'VS Code' }))
    expect(openExternal).toHaveBeenCalledWith({ projectId: 'project-1', appId: 'vscode' })
    expect(window.localStorage.getItem(PREFERRED_EDITOR_STORAGE_KEY)).toBe('vscode')

    // Ctrl+Alt+T opens the docked right sidebar directly to the in-app Terminal tab.
    fireEvent.keyDown(window, { key: 't', code: 'KeyT', ctrlKey: true, altKey: true })
    const terminalDock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    expect(await within(terminalDock).findByRole('button', { name: 'Terminal 1' })).toBeVisible()
    expect(within(terminalDock).getByRole('status')).toHaveTextContent('Connected')
    expect(within(header).getByRole('button', { name: 'Open workspace externally' })).toBeVisible()
    expect(within(header).queryByRole('button', { name: 'Terminal' })).not.toBeInTheDocument()

    // Pressing Ctrl+Alt+T again closes the Terminal dock and restores focus to the Terminal icon.
    fireEvent.keyDown(window, { key: 't', code: 'KeyT', ctrlKey: true, altKey: true })
    expect(
      screen.queryByRole('complementary', { name: 'Workspace inspector' })
    ).not.toBeInTheDocument()
    expect(within(header).getByRole('button', { name: 'Terminal' })).toHaveFocus()

    // Plan header trigger shows blocker accessible label without a badge pill and restores focus on Escape.
    expect(header.querySelector('[data-slot="badge"]')).toBeNull()
    const planButton = within(header).getByRole('button', { name: 'Plan (1 blocker)' })
    await user.click(planButton)
    const dock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    expect(await within(dock).findByText('Waiting on CI')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(
      screen.queryByRole('complementary', { name: 'Workspace inspector' })
    ).not.toBeInTheDocument()
    expect(within(header).getByRole('button', { name: 'Plan (1 blocker)' })).toHaveFocus()
  })

  it('user opens the right inspector or expands the left sidebar when width is below 1200px, then only one sidebar stays open', async () => {
    const user = userEvent.setup()
    activeViewportStub = stubViewportWidth(1_000)

    const session = createSessionSlice()
    session.transcript = await createTranscript({ id: 'compact-mutual-exclusion', messages: [] })

    const { container } = render(
      <TooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
        <ProviderLibraryProvider>
          <SidebarProvider defaultOpen={true}>
            <Sidebar>
              <div>Navigation</div>
            </Sidebar>
            <SidebarTrigger />
            <ChatMain
              compactions={createCompactions()}
              responses={idleResponses()}
              session={session}
            />
          </SidebarProvider>
        </ProviderLibraryProvider>
      </TooltipProvider>
    )

    const leftSidebar = container.querySelector('[data-slot="sidebar"]')
    expect(leftSidebar).toHaveAttribute('data-state', 'expanded')
    expect(
      screen.queryByRole('complementary', { name: 'Workspace inspector' })
    ).not.toBeInTheDocument()

    const header = screen.getByRole('group', { name: 'Conversation workspace' })
    await user.click(within(header).getByRole('button', { name: 'Changes' }))

    expect(screen.getByRole('complementary', { name: 'Workspace inspector' })).toBeVisible()
    expect(leftSidebar).toHaveAttribute('data-state', 'collapsed')

    await user.click(screen.getByRole('button', { name: 'Toggle Sidebar' }))

    expect(leftSidebar).toHaveAttribute('data-state', 'expanded')
    expect(
      screen.queryByRole('complementary', { name: 'Workspace inspector' })
    ).not.toBeInTheDocument()

    // Reopening via keyboard shortcut in a compact desktop window also collapses the left sidebar.
    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true, altKey: true })
    expect(screen.getByRole('complementary', { name: 'Workspace inspector' })).toBeVisible()
    expect(leftSidebar).toHaveAttribute('data-state', 'collapsed')
  })

  it('user shrinks a wide window below 1200px when both sidebars are open, then the left sidebar collapses and inspector stays', async () => {
    const user = userEvent.setup()
    const viewport = stubViewportWidth(1_440)
    activeViewportStub = viewport

    const session = createSessionSlice()
    session.transcript = await createTranscript({ id: 'wide-to-compact-resize', messages: [] })

    const { container } = render(
      <TooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
        <ProviderLibraryProvider>
          <SidebarProvider defaultOpen={true}>
            <Sidebar>
              <div>Navigation</div>
            </Sidebar>
            <SidebarTrigger />
            <ChatMain
              compactions={createCompactions()}
              responses={idleResponses()}
              session={session}
            />
          </SidebarProvider>
        </ProviderLibraryProvider>
      </TooltipProvider>
    )

    const leftSidebar = container.querySelector('[data-slot="sidebar"]')
    expect(leftSidebar).toHaveAttribute('data-state', 'expanded')

    const header = screen.getByRole('group', { name: 'Conversation workspace' })
    await user.click(within(header).getByRole('button', { name: 'Changes' }))

    // Wide desktop (>= 1200px) permits both sidebars open simultaneously.
    expect(leftSidebar).toHaveAttribute('data-state', 'expanded')
    expect(screen.getByRole('complementary', { name: 'Workspace inspector' })).toBeVisible()

    act(() => {
      viewport.setWidth(1_100)
    })

    expect(leftSidebar).toHaveAttribute('data-state', 'collapsed')
    expect(screen.getByRole('complementary', { name: 'Workspace inspector' })).toBeVisible()
  })

  it('user opens and closes the external workspace menu when focused on its trigger, then no tooltip sticks open', async () => {
    const user = userEvent.setup()
    const listExternalApps = vi.fn<WorkspacesAPI['listExternalApps']>().mockResolvedValue({
      apps: [{ id: 'file-manager', name: 'Finder', category: 'file-manager' }]
    })
    const openExternal = vi.fn<WorkspacesAPI['openExternal']>().mockResolvedValue(undefined)

    const session = createSessionSlice()
    session.activeProject = {
      id: 'project-1',
      name: 'Project one',
      rootPath: '/projects/one',
      isDefault: false,
      available: true
    }
    session.transcript = await createTranscript({ id: 'external-menu-tooltip', messages: [] })

    stubWindowApi({
      ...window.api,
      workspaces: {
        ...window.api.workspaces,
        listExternalApps,
        openExternal
      }
    })

    renderChatMain({ session, responses: idleResponses() })

    const header = screen.getByRole('group', { name: 'Conversation workspace' })
    const externalTrigger = within(header).getByRole('button', {
      name: 'Open workspace externally'
    })

    // Keyboard focus opens the tooltip when the menu is closed.
    act(() => {
      externalTrigger.focus()
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('Open workspace externally')

    // Opening the popover immediately suppresses the trigger tooltip.
    await user.click(externalTrigger)
    expect(await screen.findByRole('group', { name: 'Open workspace externally' })).toBeVisible()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    // Closing via Escape restores focus to the trigger without reopening or sticking the tooltip.
    await user.keyboard('{Escape}')
    expect(
      screen.queryByRole('group', { name: 'Open workspace externally' })
    ).not.toBeInTheDocument()
    expect(externalTrigger).toHaveFocus()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    // Selecting an external action also closes cleanly with no stuck tooltip.
    await user.click(externalTrigger)
    const reopenedMenu = await screen.findByRole('group', { name: 'Open workspace externally' })
    await user.click(within(reopenedMenu).getByRole('button', { name: 'Reveal in Finder' }))
    expect(openExternal).toHaveBeenCalledWith({ projectId: 'project-1', appId: 'file-manager' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('user starts a new chat when a workspace is bound, then Files, Terminal, and external handoff work before sending', async () => {
    const user = userEvent.setup()
    const listExternalApps = vi.fn<WorkspacesAPI['listExternalApps']>().mockResolvedValue({
      apps: [{ id: 'file-manager', name: 'Finder', category: 'file-manager' }]
    })
    const listFiles = vi.fn<WorkspacesAPI['listFiles']>().mockResolvedValue({
      projectId: 'project-1',
      entries: [{ name: 'README.md', path: 'README.md', kind: 'file', depth: 0, size: 12 }],
      truncated: false
    })
    const session: ChatActiveSessionSlice = {
      ...createSessionSlice(),
      activeConversation: null,
      activeProject: {
        id: 'project-1',
        name: 'Project one',
        rootPath: '/projects/one',
        isDefault: false,
        available: true
      }
    }
    stubWindowApi({
      ...window.api,
      workspaces: {
        ...window.api.workspaces,
        listExternalApps,
        listFiles
      }
    })

    renderChatMain({ session, responses: idleResponses() })

    expect(screen.getByText('Working in')).toBeVisible()
    const header = screen.getByRole('group', { name: 'Conversation workspace' })
    expect(within(header).getByRole('button', { name: 'Open workspace externally' })).toBeVisible()
    expect(within(header).getByRole('button', { name: 'Terminal' })).toBeVisible()
    await user.click(within(header).getByRole('button', { name: 'Files' }))
    expect(screen.getByRole('complementary', { name: 'Workspace inspector' })).toBeVisible()
  })

  it('user opens the right inspector when viewport is 1280px, then the left sidebar auto-collapses', async () => {
    const user = userEvent.setup()
    activeViewportStub = stubViewportWidth(1_280)

    const session = createSessionSlice()
    session.transcript = await createTranscript({ id: 'laptop-1280', messages: [] })

    const { container } = render(
      <TooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
        <ProviderLibraryProvider>
          <SidebarProvider defaultOpen={true}>
            <Sidebar>
              <div>Navigation</div>
            </Sidebar>
            <SidebarTrigger />
            <ChatMain
              compactions={createCompactions()}
              responses={idleResponses()}
              session={session}
            />
          </SidebarProvider>
        </ProviderLibraryProvider>
      </TooltipProvider>
    )

    const leftSidebar = container.querySelector('[data-slot="sidebar"]')
    expect(leftSidebar).toHaveAttribute('data-state', 'expanded')

    const header = screen.getByRole('group', { name: 'Conversation workspace' })
    await user.click(within(header).getByRole('button', { name: 'Changes' }))

    expect(screen.getByRole('complementary', { name: 'Workspace inspector' })).toBeVisible()
    expect(leftSidebar).toHaveAttribute('data-state', 'collapsed')
  })

  it('user receives a pending approval when follow-ups are queued, then the queue compacts and composer notes the approval', async () => {
    const session = {
      ...createSessionSlice(),
      activeConversation: { id: 'conversation-approval-queue', title: 'Approval queue' },
      transcript: await createTranscript({
        id: 'approval-with-queue',
        messages: [approvalMessage([pendingPermission])]
      })
    }

    renderChatMain({
      session,
      responses: {
        ...createResponseSlice(),
        followUps: {
          items: [{ id: 'fu-1', text: 'Next prompt' }],
          paused: false,
          busy: false,
          add: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
          edit: vi.fn<() => void>(),
          save: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
          remove: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
          swap: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
          setPaused: vi.fn<() => void>(),
          refresh: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
        }
      }
    })

    const queue = screen.getByRole('region', { name: 'Follow-up queue' })
    expect(within(queue).getByRole('status')).toHaveTextContent('Up next· 1 queued')
    expect(queue.querySelector('ol')).toHaveAttribute('hidden')
    expect(
      screen.getByText('Review the pending approval above, or type a follow-up.')
    ).toBeVisible()
  })

  it('user clicks Inspect on a SpawnAgent card or status bar when a worker awaits approval, then Right Dock opens on that worker', async () => {
    const user = userEvent.setup()
    const subagentRun = {
      runId: 'run-chat-1',
      sessionId: 'conversation-1',
      parentToolCallId: 'tc-spawn-1',
      workerId: 'worker-chat-1',
      role: 'coder',
      title: 'Patch login handler',
      task: 'Update login validation',
      state: 'waiting_approval' as const,
      contextMode: 'isolated' as const,
      isolationMode: 'worktree' as const,
      sandboxMode: 'workspace-write' as const,
      approvalMode: 'ask' as const,
      delegationDepth: 1,
      pendingApprovalId: '00000000-0000-4000-8000-000000000055',
      budget: {
        stepsUsed: 2,
        maxSteps: 10,
        toolCallsUsed: 3,
        maxToolCalls: 32,
        inputTokensUsed: 2_000,
        maxInputTokens: 64_000,
        elapsedMs: 3_000,
        timeoutMs: 180_000
      },
      usage: {
        inputTokens: 2_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        totalTokens: 2_500,
        stepsWithUsage: 2
      },
      worktree: {
        state: 'ready_for_merge' as const,
        branchName: 'mico/login',
        mergePolicy: 'manual' as const
      },
      createdAt: 1_000,
      updatedAt: 2_000
    }
    const subagentApproval: ToolPermissionData = {
      ...pendingPermission,
      approvalId: '00000000-0000-4000-8000-000000000055',
      toolCallId: 'tc-sub-bash-1',
      sourceSubagent: {
        subagentRunId: 'run-chat-1',
        workerId: 'worker-chat-1',
        role: 'coder'
      }
    }

    const session = {
      ...createSessionSlice(),
      transcript: await createTranscript({
        id: 'conversation-1',
        messages: [
          {
            id: 'assistant-spawn',
            role: 'assistant',
            parts: [
              {
                type: 'dynamic-tool',
                toolCallId: 'tc-spawn-1',
                toolName: 'SpawnAgent',
                state: 'input-available',
                input: {
                  role: 'coder',
                  title: 'Patch login handler',
                  task: 'Update login validation'
                }
              },
              {
                type: 'data-tool-permission',
                data: subagentApproval
              }
            ]
          }
        ]
      })
    }

    stubWindowApi({
      ...window.api,
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([subagentRun]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run: subagentRun,
          events: [],
          hasHistory: true
        })
      }
    })

    act(() => {
      applySubagentEvent({ type: 'subagent.upsert', sessionId: 'conversation-1', run: subagentRun })
    })

    renderChatMain({ session })

    // SubagentsStatusBar surfaces amber approval CTA and worktree ready CTA.
    const statusBar = screen.getByRole('region', { name: 'Subagent activity' })
    expect(within(statusBar).getByRole('button', { name: '1 agent needs approval' })).toBeVisible()
    expect(within(statusBar).getByRole('button', { name: '1 worktree ready' })).toBeVisible()

    // ChatApproval shows worker origin context with View worker jump button.
    const composerApproval = screen.getByRole('group', { name: 'Pending tool approval' })
    expect(within(composerApproval).getByText('worker-chat-1')).toBeVisible()
    expect(within(composerApproval).getByRole('button', { name: 'View worker' })).toBeVisible()

    // SpawnAgent card renders inline with Inspect button that opens Right Dock on the Agents tab.
    const transcript = await screen.findByLabelText('Messages')
    await user.click(within(transcript).getByRole('button', { name: 'Inspect' }))

    const dock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    expect(await within(dock).findByText('Update login validation')).toBeVisible()
    expect(within(dock).getByRole('tab', { name: /Agents/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })

  it('user switches to a saved conversation when persisted subagents exist, then runs preload into header badge and status bar', async () => {
    const persistedRun = {
      runId: 'run-persisted-1',
      sessionId: 'conversation-2',
      workerId: 'worker-persisted-1',
      role: 'coder',
      title: 'Migrate API schema',
      task: 'Update IPC handlers',
      state: 'waiting_merge' as const,
      contextMode: 'isolated' as const,
      isolationMode: 'worktree' as const,
      sandboxMode: 'workspace-write' as const,
      approvalMode: 'ask' as const,
      delegationDepth: 1,
      budget: {
        stepsUsed: 3,
        maxSteps: 10,
        toolCallsUsed: 6,
        maxToolCalls: 32,
        inputTokensUsed: 4_000,
        maxInputTokens: 64_000,
        elapsedMs: 5_000,
        timeoutMs: 180_000
      },
      usage: {
        inputTokens: 4_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 900,
        reasoningTokens: 0,
        totalTokens: 4_900,
        stepsWithUsage: 3
      },
      worktree: {
        state: 'ready_for_merge' as const,
        branchName: 'mico/api-schema',
        mergePolicy: 'manual' as const
      },
      createdAt: 1_000,
      updatedAt: 2_000
    }
    const listRuns = vi.fn<AgentsAPI['listRuns']>(async ({ sessionId }) =>
      sessionId === 'conversation-2' ? [persistedRun] : []
    )
    stubWindowApi({
      ...window.api,
      agents: {
        listRuns
      }
    })

    const firstSession: ChatActiveSessionSlice = {
      ...createSessionSlice(),
      activeConversation: { id: 'conversation-1', title: 'Empty agents chat' },
      transcript: await createTranscript({ id: 'conversation-1', messages: [] })
    }
    const secondSession: ChatActiveSessionSlice = {
      ...createSessionSlice(),
      activeConversation: { id: 'conversation-2', title: 'Persisted agents chat' },
      transcript: await createTranscript({ id: 'conversation-2', messages: [] })
    }

    const { rerenderChatMain } = renderChatMain({
      session: firstSession,
      responses: idleResponses()
    })

    await waitFor(() => expect(listRuns).toHaveBeenCalledWith({ sessionId: 'conversation-1' }))
    expect(screen.queryByRole('region', { name: 'Subagent activity' })).not.toBeInTheDocument()

    rerenderChatMain({ session: secondSession, responses: idleResponses() })

    await waitFor(() => expect(listRuns).toHaveBeenCalledWith({ sessionId: 'conversation-2' }))
    const header = screen.getByRole('group', { name: 'Conversation workspace' })
    const agents = await within(header).findByRole('button', { name: 'Agents (1 ready to merge)' })
    expect(agents).toBeVisible()
    expect(agents).toHaveTextContent('1 ready')
    const statusBar = await screen.findByRole('region', { name: 'Subagent activity' })
    expect(within(statusBar).getByRole('button', { name: '1 worktree ready' })).toBeVisible()
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: persistedRun.sessionId,
        run: {
          ...persistedRun,
          updatedAt: 3000,
          worktree: { ...persistedRun.worktree, state: 'conflict' }
        }
      })
    })
    expect(agents).toHaveAccessibleName('Agents (1 merge conflict)')
    expect(agents).toHaveTextContent('1 conflict')
    expect(within(statusBar).getByRole('button', { name: '1 merge conflict' })).toBeVisible()
    expect(within(statusBar).queryByText('1 worktree ready')).not.toBeInTheDocument()
  })
})
