import '@testing-library/jest-dom/vitest'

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
import type { MicoUIMessage } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { ChatAPI, SessionsAPI } from '@shared/ipc/contracts'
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
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      ...window.api,
      chat: { ...window.api.chat, ...chat },
      sessions,
      workspaces: { list: async () => [] }
    }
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

describe('ChatMain', () => {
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
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={compactions}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'disabled'
          }}
        />
      </ProviderLibraryProvider>
    )
    const transcript = await screen.findByLabelText('Messages')
    expect(within(transcript).getByRole('status')).toHaveTextContent('Summarizing conversation…')
    expect(screen.getByRole('textbox')).toBeDisabled()
    await user.click(within(transcript).getByRole('button', { name: 'Cancel summary' }))
    expect(compactions.cancelCompaction).toHaveBeenCalledWith('conversation-1')
    expect(within(transcript).getByRole('status')).toHaveTextContent('Summarizing conversation…')
  })

  it.each([
    { status: 'accepted' as const, text: 'Context compacted.', role: 'status' },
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
      const { rerender } = render(
        <ProviderLibraryProvider>
          <ChatMain
            compactions={compactions}
            session={session}
            responses={{
              ...createResponseSlice(),
              response: { status: 'idle' },
              isTurnActive: false,
              composerMode: 'send'
            }}
          />
        </ProviderLibraryProvider>
      )
      const transcript = await screen.findByLabelText('Messages')
      expect(within(transcript).getByRole(state.role)).toHaveTextContent(state.text)
      rerender(
        <ProviderLibraryProvider>
          <ChatMain
            compactions={compactions}
            session={{
              ...session,
              activeConversation: { id: 'conversation-2', title: 'Other chat' },
              transcript: await createTranscript({ id: 'other-chat', messages: [] })
            }}
            responses={{
              ...createResponseSlice(),
              response: { status: 'idle' },
              isTurnActive: false,
              composerMode: 'send'
            }}
          />
        </ProviderLibraryProvider>
      )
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
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={compactions}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send'
          }}
        />
      </ProviderLibraryProvider>
    )
    const transcript = await screen.findByLabelText('Messages')
    await user.click(within(transcript).getByRole('button', { name: 'Retry summary' }))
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
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={compactions}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'streaming', conversationId: 'conversation-1' }
          }}
        />
      </ProviderLibraryProvider>
    )
    const transcript = await screen.findByLabelText('Messages')
    expect(within(transcript).getByRole('button', { name: 'Retry summary' })).toBeDisabled()
    expect(within(transcript).getByRole('alert')).toBeVisible()
  })

  it('user dismisses a failed summary notice when the outcome persists, then it stays hidden until a new attempt', async () => {
    const user = userEvent.setup()
    const compactions = createCompactions()
    const failedState = {
      status: 'failed' as const,
      message: 'Could not summarize this conversation. Use /compact to try again.'
    }
    compactions.states = new Map([['conversation-1', failedState]])
    const session = {
      ...createSessionSlice(),
      transcript: await createTranscript({ id: 'summary-dismiss', messages: [] })
    }
    const view = render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={compactions}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send'
          }}
        />
      </ProviderLibraryProvider>
    )
    const transcript = await screen.findByLabelText('Messages')
    await user.click(within(transcript).getByRole('button', { name: 'Dismiss' }))
    expect(within(transcript).queryByRole('alert')).not.toBeInTheDocument()

    // The acknowledged outcome stays hidden while the owner keeps it published.
    view.rerender(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={compactions}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send'
          }}
        />
      </ProviderLibraryProvider>
    )
    expect(within(transcript).queryByRole('alert')).not.toBeInTheDocument()

    // A new attempt has its own state and becomes visible again.
    compactions.states = new Map([
      ['conversation-1', { status: 'pending' as const, requestId: 'summary-2' }]
    ])
    view.rerender(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={compactions}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send'
          }}
        />
      </ProviderLibraryProvider>
    )
    expect(within(transcript).getByRole('status')).toHaveTextContent('Summarizing conversation…')
  })

  it('user dismisses a settled summary outcome when it is acknowledged, then it stays hidden', async () => {
    const user = userEvent.setup()
    const compactions = createCompactions()
    compactions.states = new Map([['conversation-1', { status: 'accepted' as const }]])
    const session = {
      ...createSessionSlice(),
      transcript: await createTranscript({ id: 'summary-accepted', messages: [] })
    }
    const view = render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={compactions}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send'
          }}
        />
      </ProviderLibraryProvider>
    )
    const transcript = await screen.findByLabelText('Messages')
    await user.click(within(transcript).getByRole('button', { name: 'Dismiss' }))
    expect(within(transcript).queryByRole('status')).not.toBeInTheDocument()

    // The acknowledged outcome stays hidden while the owner keeps it published.
    view.rerender(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={compactions}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send'
          }}
        />
      </ProviderLibraryProvider>
    )
    expect(within(transcript).queryByRole('status')).not.toBeInTheDocument()
  })

  it('user checks a measured request when it completes, then the budget and shortened results are explained', async () => {
    const session = createSessionSlice()
    session.transcript = await createTranscript({ id: 'conversation-1', messages: [] })
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send',
            contextMeasurement: {
              policyId: 'unicode-heuristic-v1',
              estimatedInputTokens: 1234,
              applicationInputBudgetTokens: 10_000,
              shortenedToolResults: 2
            }
          }}
        />
      </ProviderLibraryProvider>
    )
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
  beforeEach(async () => {
    // These scenarios verify layout and approvals after the lazy transcript is available.
    await import('./conversation/chat-message-list')
    const library = {
      configurations: [
        { provider: 'ollama' as const, baseUrl: 'http://localhost:11434', enabled: true }
      ],
      customProviders: [],
      models: [
        {
          id: 'ollama:qwen3',
          provider: 'ollama',
          modelId: 'qwen3:8b',
          displayName: 'Qwen 3 8B',
          enabled: true
        }
      ],
      // SAFETY: the provider library is served with the model unselected, then selected.
      selectedModelId: null as string | null
    }
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        chat: {
          getSkillCatalog: vi
            .fn<typeof window.api.chat.getSkillCatalog>()
            .mockResolvedValue({ skills: [], diagnostics: [] }),
          getCapabilities: vi
            .fn<() => Promise<ModelReasoningCapabilities | null>>()
            .mockResolvedValue(null)
        },
        providers: {
          getLibrary: vi
            .fn<() => Promise<typeof library>>()
            .mockResolvedValueOnce(library)
            .mockResolvedValue({ ...library, selectedModelId: 'ollama:qwen3' }),
          // The provider context flushes unsaved drafts on unmount; keep it a no-op here.
          saveLibrary: vi
            .fn<(persisted: typeof library) => Promise<typeof library>>()
            .mockImplementation(async (persisted) => persisted),
          selectModel: vi
            .fn<(modelId: string | null) => Promise<string | null>>()
            .mockResolvedValue('ollama:qwen3')
        },
        windowControls: {
          onProviderDraftFlush: vi
            .fn<(listener: () => Promise<void>) => () => void>()
            .mockReturnValue(() => undefined)
        }
      }
    })
  })

  it('user reviews a pending command when messages are visible, then approval controls stay outside the transcript', async () => {
    const session = createSessionSlice()
    session.transcript = await createTranscript({
      id: 'chat-approval',
      messages: [approvalMessage([pendingPermission])]
    })
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={createResponseSlice()}
        />
      </ProviderLibraryProvider>
    )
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
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={createResponseSlice()}
        />
      </ProviderLibraryProvider>
    )
    const approvalGroup = screen.getByRole('group', { name: 'Pending tool approval' })
    const approvalCounter = within(approvalGroup).getByText('1 of 2')
    expect(approvalCounter).toBeVisible()
    expect(approvalCounter).toHaveAttribute('data-slot', 'badge')
    expect(approvalCounter).toHaveAttribute('data-variant', 'warning')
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
    const { rerender } = render(
      <ProviderLibraryProvider>
        <ChatMain compactions={createCompactions()} session={session} responses={responses} />
      </ProviderLibraryProvider>
    )
    expect(screen.getByRole('group', { name: 'Pending tool approval' })).toBeVisible()
    rerender(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={{
            ...session,
            activeConversation: { id: 'conversation-2', title: 'Other chat' },
            transcript: await createTranscript({ id: 'chat-other', messages: [] })
          }}
          responses={responses}
        />
      </ProviderLibraryProvider>
    )
    expect(screen.queryByRole('group', { name: 'Pending tool approval' })).not.toBeInTheDocument()
    rerender(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={{
            ...responses,
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send'
          }}
        />
      </ProviderLibraryProvider>
    )
    expect(screen.queryByRole('group', { name: 'Pending tool approval' })).not.toBeInTheDocument()
  })

  it('user opens a bound conversation when a workspace exists, then its entry appears once at the top', async () => {
    const user = userEvent.setup()
    const session = createSessionSlice()
    session.activeProject = {
      id: 'project-1',
      name: 'Project one',
      rootPath: '/projects/one',
      isDefault: false
    }
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={createResponseSlice()}
        />
      </ProviderLibraryProvider>
    )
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

  it('user keeps the stop control when a response reconnects, then it stays visible', () => {
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={createSessionSlice()}
          responses={createResponseSlice()}
        />
      </ProviderLibraryProvider>
    )

    expect(screen.getByRole('button', { name: 'Stop response' })).toBeVisible()
  })

  it('user cannot open a saved conversation when loading fails, then a retry instruction is visible', () => {
    const session = createSessionSlice()
    session.activationError = 'Could not open this conversation. Select it again to retry.'
    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={createResponseSlice()}
        />
      </ProviderLibraryProvider>
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not open this conversation. Select it again to retry.'
    )
  })

  it('user stores the chosen model when picking it from the composer, then it persists', async () => {
    const user = userEvent.setup()
    const session = createSessionSlice()

    render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={{
            ...createResponseSlice(),
            response: { status: 'idle' },
            isTurnActive: false,
            composerMode: 'send'
          }}
        />
      </ProviderLibraryProvider>
    )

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
        isDefault: true
      }
    }
    const activeSession: ChatActiveSessionSlice = {
      ...emptySession,
      activeConversation: { id: 'conversation-1', title: 'First chat' },
      transcript: await createTranscript({ id: 'stable-composer', messages: [] })
    }
    const responses: ChatResponseSlice = {
      ...createResponseSlice(),
      response: { status: 'idle' },
      isTurnActive: false,
      composerMode: 'send'
    }
    const compactions = createCompactions()
    const { rerender } = render(
      <ProviderLibraryProvider>
        <ChatMain compactions={compactions} session={emptySession} responses={responses} />
      </ProviderLibraryProvider>
    )
    const textareaBefore = screen.getByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(window.api.chat.getSkillCatalog).toHaveBeenCalledTimes(1))

    rerender(
      <ProviderLibraryProvider>
        <ChatMain compactions={compactions} session={activeSession} responses={responses} />
      </ProviderLibraryProvider>
    )
    const textareaAfter = screen.getByRole('textbox', { name: 'Message' })
    expect(textareaAfter).toBe(textareaBefore)
    expect(window.api.chat.getSkillCatalog).toHaveBeenCalledTimes(1)
  })

  it('user sees a steering error when steering fails, then a destructive alert offers dismiss or status check inside the bottom dock', async () => {
    const user = userEvent.setup()
    const dismiss = vi.fn<() => void>()
    const refresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const session = createSessionSlice()
    const baseResponses = createResponseSlice()

    const { container, rerender } = render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={{
            ...baseResponses,
            steering: {
              receipts: [],
              error: 'Could not confirm correction delivery.',
              refresh,
              dismiss
            }
          }}
        />
      </ProviderLibraryProvider>
    )

    const dock = container.querySelector('.chat-bottom-dock')
    expect(dock).not.toBeNull()
    const alert = screen.getByRole('alert')
    expect(dock?.contains(alert)).toBe(true)
    expect(alert).toHaveAttribute('data-slot', 'alert')
    expect(alert).toHaveAttribute('data-variant', 'destructive')
    expect(alert).toHaveTextContent('Could not confirm correction delivery.')

    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }))
    expect(dismiss).toHaveBeenCalledOnce()

    rerender(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={{
            ...baseResponses,
            steering: {
              receipts: [],
              error: 'Correction status unknown.',
              refresh
            }
          }}
        />
      </ProviderLibraryProvider>
    )

    const retryAlert = screen.getByRole('alert')
    await user.click(within(retryAlert).getByRole('button', { name: 'Check status' }))
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('user views queued follow-ups when messages are waiting, then the slip shows a badge counter, hairline separator, and keyboard hints', () => {
    const session = createSessionSlice()
    const { container } = render(
      <ProviderLibraryProvider>
        <ChatMain
          compactions={createCompactions()}
          session={session}
          responses={{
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
              remove: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
              swap: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
              setPaused: vi.fn<() => void>(),
              refresh: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
            }
          }}
        />
      </ProviderLibraryProvider>
    )

    const dock = container.querySelector('.chat-bottom-dock')
    const queue = screen.getByRole('region', { name: 'Follow-up queue' })
    expect(dock?.contains(queue)).toBe(true)
    expect(queue.querySelector('[data-slot="paper"][data-stock="slip"]')).not.toBeNull()
    const counter = queue.querySelector('[data-slot="badge"][data-variant="secondary"]')
    expect(counter).toHaveTextContent('2')
    expect(queue.querySelectorAll('[data-slot="separator"][data-variant="hairline"]')).toHaveLength(
      1
    )
    expect(queue.querySelectorAll('kbd[data-slot="kbd"]').length).toBeGreaterThanOrEqual(3)
  })
})
