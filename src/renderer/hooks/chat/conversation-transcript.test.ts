import type { ChatMessage } from '@mico/protocol'
import { FakeChatAPI } from '@renderer/test/fake-chat-api'
import { stubWindowApi } from '@renderer/test/window-api'
import type { SessionsAPI } from '@shared/ipc/contracts'
import { act } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { type ChatSession, createChatSessionInstance } from './chat-session-factory'
import { reconcileSessionRecovery } from './chat-session-recovery'
import { toUiMessages } from './conversation-transcript'

describe('toUiMessages and reconcileSessionRecovery stable slot identities', () => {
  it('user reloads saved messages when prefix roles match, then existing message IDs stay stable until divergence', () => {
    const persisted: ChatMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'First prompt' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'First reply' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Second prompt' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Second reply' }] }
    ]

    const existing = [
      {
        id: 'live-uuid-u1',
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'First prompt' }]
      },
      {
        id: 'live-uuid-a1',
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: 'First reply' }]
      },
      {
        id: 'live-uuid-u2',
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'Second prompt' }]
      },
      {
        id: 'live-uuid-a2',
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: 'Partial' }]
      }
    ]

    const reconciled = toUiMessages(persisted, [], {
      conversationId: 'conv-1',
      existingMessages: existing
    })
    expect(reconciled.map((msg) => msg.id)).toEqual([
      'live-uuid-u1',
      'live-uuid-a1',
      'live-uuid-u2',
      'live-uuid-a2'
    ])

    const diverged: ChatMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'First prompt' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'First reply' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Extra assistant message' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Later user message' }] }
    ]
    const divergedUi = toUiMessages(diverged, [], {
      conversationId: 'conv-1',
      branchId: 'feature',
      existingMessages: existing
    })
    expect(divergedUi.map((msg) => msg.id)).toEqual([
      'live-uuid-u1',
      'live-uuid-a1',
      'conv-1:feature-msg-2-assistant',
      'conv-1:feature-msg-3-user'
    ])
  })

  it('user stops a turn when an unsaved optimistic tail exists, then recovery restores draft and keeps prefix IDs', async () => {
    const fakeChatApi = new FakeChatAPI()
    const load = vi.fn<SessionsAPI['load']>().mockResolvedValue({
      id: 'conv-recover',
      title: 'Recovered chat',
      defaultProfile: null,
      sandboxMode: 'workspace-write',
      approvalMode: 'ask',
      createdAt: 1,
      updatedAt: 2,
      lastActivityAt: 2,
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'Turn 1' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'Saved answer 1' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Turn 2' }] }
      ],
      steering: [],
      recovery: null
    })
    stubWindowApi({
      chat: fakeChatApi,
      sessions: { load }
    })

    const sessionsMap = new Map<string, ChatSession>()
    const settlingState = { status: 'settling' as const, conversationId: 'conv-recover' }
    let settledId: string | undefined

    const session = createChatSessionInstance(
      {
        conversation: { id: 'conv-recover', title: 'Recovered chat' },
        messages: [],
        selection: {
          modelEntryId: null,
          thinkingEffort: 'default',
          sandboxMode: 'workspace-write',
          approvalMode: 'ask'
        },
        project: null,
        followUps: [],
        receipts: []
      },
      {
        sessionsMap,
        getResponse: () => settlingState,
        onResponseState: () => undefined,
        onResponseSettled: (id) => {
          settledId = id
        },
        onQueuePublish: () => undefined,
        onApprovalPendingChange: () => undefined,
        setContextEstimate: () => undefined,
        refreshRecovery: async () => undefined
      }
    )

    const restoreDraft = vi.fn<(id: string) => void>()
    session.restoreDraft = restoreDraft
    session.chat.messages = [
      {
        id: 'sdk-msg-u1',
        role: 'user',
        parts: [{ type: 'text', text: 'Turn 1' }]
      },
      {
        id: 'sdk-msg-a1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Saved answer 1' }]
      },
      {
        id: 'sdk-msg-u2',
        role: 'user',
        parts: [{ type: 'text', text: 'Turn 2' }]
      },
      {
        id: 'sdk-msg-uncommitted-u3',
        role: 'user',
        parts: [{ type: 'text', text: 'Unsaved tail' }]
      }
    ]
    sessionsMap.set('conv-recover', session)

    await act(async () => {
      await reconcileSessionRecovery('conv-recover', {
        sessionsMap,
        getResponse: () => settlingState,
        isCompacting: () => false,
        onResponseState: () => undefined,
        onResponseSettled: (id) => {
          settledId = id
        }
      })
    })

    expect(restoreDraft).toHaveBeenCalledWith('conv-recover')
    expect(settledId).toBe('conv-recover')
    expect(session.chat.messages.map((msg) => msg.id)).toEqual([
      'sdk-msg-u1',
      'sdk-msg-a1',
      'sdk-msg-u2'
    ])
  })
})
