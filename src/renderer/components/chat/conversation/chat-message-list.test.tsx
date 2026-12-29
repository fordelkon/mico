import type { MicoUIMessage } from '@renderer/types/chat'
import type { SteeringReceipt } from '@mico/protocol'
import type { RenderResult } from '@testing-library/react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChatMessageList } from './chat-message-list'

afterEach(() => {
  vi.useRealTimers()
})

function RetryHarness(): React.JSX.Element {
  const [wasRetried, setWasRetried] = React.useState(false)

  if (wasRetried) return <output>Retry requested</output>

  return (
    <ChatMessageList
      conversationId="conversation-1"
      errorMessage="The chat provider could not complete the response."
      isResponding={false}
      messages={[]}
      onRetry={() => setWasRetried(true)}
    />
  )
}

function renderMessageList(
  overrides: Partial<React.ComponentProps<typeof ChatMessageList>> = {}
): RenderResult {
  return render(
    <ChatMessageList
      conversationId="conversation-1"
      isResponding={false}
      messages={[]}
      {...overrides}
    />
  )
}

describe('ChatMessageList', () => {
  it('user receives another streamed chunk when earlier messages are unchanged, then their parts are not read again and the new chunk renders', () => {
    let stablePartsReads = 0
    const stableParts: MicoUIMessage['parts'] = [
      { type: 'text', text: 'Earlier message', state: 'done' }
    ]
    const stableMessage = {
      id: 'user-1',
      role: 'user' as const,
      get parts() {
        stablePartsReads += 1
        return stableParts
      }
    }
    const { rerender } = renderMessageList({
      isResponding: true,
      messages: [
        stableMessage,
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'First chunk', state: 'streaming' }]
        }
      ]
    })
    const readsBeforeNextChunk = stablePartsReads

    rerender(
      <ChatMessageList
        conversationId="conversation-1"
        isResponding
        messages={[
          stableMessage,
          {
            id: 'assistant-1',
            role: 'assistant',
            parts: [{ type: 'text', text: 'First chunk, then more', state: 'streaming' }]
          }
        ]}
      />
    )

    expect(stablePartsReads).toBe(readsBeforeNextChunk)
    expect(screen.getAllByTestId('answer-content').at(-1)).toHaveTextContent(
      'First chunk, then more'
    )
  })

  it('user waits through a retry countdown when its timer advances, then the countdown ticks and the transcript is not read again', async () => {
    vi.useFakeTimers()
    class ObservableMessages extends Array<MicoUIMessage> {
      latestMessageReads = 0

      override at(index: number): MicoUIMessage | undefined {
        this.latestMessageReads += 1
        return super.at(index)
      }
    }
    const messages = new ObservableMessages()

    renderMessageList({
      messages,
      retry: { attempt: 2, maxAttempts: 5, retryDelayMs: 2_000, startedAt: Date.now() }
    })
    const visibleCountdown = (): string => {
      const countdown = screen.getByText(/^Retrying in \d+s/)
      return countdown.textContent ?? ''
    }
    expect(visibleCountdown()).toBe('Retrying in 2s')
    expect(screen.getByText('Attempt 2 of 5')).toBeVisible()
    const readsBeforeCountdownTick = messages.latestMessageReads

    await act(() => vi.advanceTimersByTimeAsync(1_500))

    expect(visibleCountdown()).toBe('Retrying in 1s')
    expect(messages.latestMessageReads).toBe(readsBeforeCountdownTick)
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(screen.getByText('Retrying…')).toBeVisible()
  })

  it('user sees a pending thinking state when the response has no content, then it clears on text', () => {
    const userMessage = {
      id: 'user-1',
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'What should I work on next?' }]
    }
    const { rerender } = renderMessageList({ isResponding: true, messages: [userMessage] })
    expect(screen.getByRole('status')).toBeVisible()

    rerender(
      <ChatMessageList
        conversationId="conversation-1"
        isResponding
        messages={[userMessage, { id: 'assistant-1', role: 'assistant', parts: [] }]}
      />
    )

    expect(screen.getByRole('status')).toBeVisible()

    rerender(
      <ChatMessageList
        conversationId="conversation-1"
        isResponding
        messages={[
          userMessage,
          {
            id: 'assistant-1',
            role: 'assistant',
            parts: [{ type: 'text', text: 'Start with the most important task.' }]
          }
        ]}
      />
    )

    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getAllByTestId('answer-content').at(-1)).toHaveTextContent(
      'Start with the most important task.'
    )
  })

  it.each([
    { parts: [{ type: 'text', text: '', state: 'streaming' }] },
    { parts: [{ type: 'step-start' }] }
  ] satisfies { parts: MicoUIMessage['parts'] }[])(
    'user waits when the first assistant part has no visible content, then Working remains until text arrives',
    ({ parts }) => {
      const message: MicoUIMessage = { id: 'assistant-pending', role: 'assistant', parts }
      const { rerender } = renderMessageList({
        isResponding: true,
        isThinkingEnabled: false,
        messages: [message]
      })

      expect(screen.getByRole('status')).toHaveTextContent('Working')

      rerender(
        <ChatMessageList
          conversationId="conversation-1"
          isResponding
          isThinkingEnabled={false}
          messages={[{ ...message, parts: [{ type: 'text', text: 'The answer is ready.' }] }]}
        />
      )

      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(screen.getByTestId('answer-content')).toHaveTextContent('The answer is ready.')
    }
  )

  it('user sees a working status when the effort is off and nothing streams yet, then the wait stays visible', () => {
    const userMessage = {
      id: 'user-1',
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'What should I work on next?' }]
    }

    renderMessageList({ isResponding: true, isThinkingEnabled: false, messages: [userMessage] })

    // The pending row stays visible without thinking; it just stops claiming "Thinking".
    expect(screen.getByRole('status')).toHaveTextContent('Working')
    expect(screen.queryByRole('button', { name: 'Thinking' })).toBeNull()
  })

  it('user loses connection when sending, then sees the cause and retry action', () => {
    renderMessageList({
      errorMessage: 'The chat provider could not complete the response.',
      onRetry: () => undefined
    })

    const outcome = screen.getByRole('alert')
    expect(outcome).toHaveTextContent('The chat provider could not complete the response.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible()
  })

  it('user retries the response when pressing Try again, then the retry callback runs', async () => {
    const user = userEvent.setup()
    render(<RetryHarness />)

    await user.click(screen.getByRole('button', { name: 'Try again' }))

    expect(screen.getByText('Retry requested')).toBeVisible()
  })

  it('user hears one stable retry announcement when the countdown ticks, then it is not repeated', () => {
    vi.useFakeTimers()
    renderMessageList({
      isResponding: true,
      retry: { attempt: 2, maxAttempts: 5, retryDelayMs: 2_000, startedAt: Date.now() }
    })

    expect(screen.getByRole('status')).toHaveTextContent('Retrying, attempt 2 of 5.')
    const announcedBeforeTick = screen.getByRole('status').textContent

    act(() => {
      vi.advanceTimersByTime(1_000)
    })

    expect(screen.getByRole('status').textContent).toBe(announcedBeforeTick)
  })

  it('user waits when an empty step retries, then retry replaces Working', () => {
    renderMessageList({
      isResponding: true,
      isThinkingEnabled: false,
      messages: [{ id: 'pending', role: 'assistant', parts: [{ type: 'step-start' }] }],
      retry: { attempt: 2, maxAttempts: 5, retryDelayMs: 800, startedAt: Date.now() }
    })
    expect(screen.getByText('Retrying…')).toBeVisible()
    expect(screen.queryByText('Working')).not.toBeInTheDocument()
  })

  it('user reads history when a reply fails, then only earlier stops keep their label', () => {
    const stopped: MicoUIMessage = {
      id: 'first',
      role: 'assistant',
      metadata: { completionState: 'stopped' },
      parts: [{ type: 'text', text: 'Partial reply' }]
    }
    renderMessageList({
      messages: [
        stopped,
        { id: 'next', role: 'user', parts: [{ type: 'text', text: 'Continue' }] },
        { ...stopped, id: 'last' }
      ],
      failureCode: 'provider_error',
      errorMessage: 'The stream ended early.'
    })
    expect(screen.getAllByText('Response stopped')).toHaveLength(1)
    expect(screen.getByRole('alert')).toHaveTextContent('The stream ended early.')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it.each([
    ['step_limit', 'Step limit reached'],
    ['token_limit', 'Output limit reached'],
    ['aborted', 'Response stopped'],
    ['no_model', 'No model selected'],
    ['process_interrupted', 'Response interrupted']
  ] as const)(
    'user reads a named heading when the failure is %s, then the detail and retry remain',
    (failureCode, heading) => {
      renderMessageList({
        errorMessage: 'Offline.',
        failureCode,
        onRetry: () => undefined
      })

      const outcome = screen.getByRole('alert')
      expect(outcome).toHaveTextContent(heading)
      expect(outcome).toHaveTextContent('Offline.')
      expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible()
    }
  )

  it('user views a settled transcript when messages finish, then all settled items isolate style and tail disables auto visibility', () => {
    const { container } = renderMessageList({
      isResponding: false,
      messages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'First' }] },
        { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Reply 1' }] },
        { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Second' }] },
        { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'Reply 2' }] }
      ]
    })

    const items = Array.from(container.querySelectorAll('[data-slot="message-scroller-item"]'))
    expect(items).toHaveLength(4)
    for (const item of items) {
      expect(item).toHaveClass('chat-message-item--settled')
    }
    expect(items[0]).not.toHaveClass('chat-message-item--tail')
    expect(items[1]).not.toHaveClass('chat-message-item--tail')
    expect(items[2]).toHaveClass('chat-message-item--tail')
    expect(items[3]).toHaveClass('chat-message-item--tail')
  })

  it('user sees Jump to latest when a reply streams, then the opaque pill shows a live cue until settled', () => {
    const { rerender } = renderMessageList({ isResponding: true })

    const jump = screen.getByRole('button', { name: 'Jump to latest', hidden: true })
    expect(jump).toHaveAttribute('data-streaming', 'true')
    expect(jump).toHaveClass('border-border-default', 'bg-surface-primary', 'hover:bg-surface-well')
    expect(jump).not.toHaveClass('backdrop-blur-xs')
    expect(jump).not.toHaveClass('hover:bg-surface-hover')
    const dot = jump.querySelector('[data-slot="streaming-indicator"]')
    expect(dot).not.toBeNull()
    expect(dot).toHaveAttribute('aria-hidden', 'true')

    rerender(<ChatMessageList conversationId="conversation-1" isResponding={false} messages={[]} />)

    const settledJump = screen.getByRole('button', { name: 'Jump to latest', hidden: true })
    expect(settledJump).not.toHaveAttribute('data-streaming')
    expect(settledJump.querySelector('[data-slot="streaming-indicator"]')).toBeNull()
  })

  it('user streams a tail reply when 100 settled turns and corrections exist, then history rows do not rerender', () => {
    const partReadsByMessageId = new Map<string, number>()
    const historicalMessages: MicoUIMessage[] = []
    for (let turn = 0; turn < 50; turn += 1) {
      const userId = `u-${turn}`
      const assistantId = `a-${turn}`
      const userParts: MicoUIMessage['parts'] = [
        { type: 'text', text: `Prompt ${turn}`, state: 'done' }
      ]
      const assistantParts: MicoUIMessage['parts'] = [
        { type: 'text', text: `Answer ${turn}`, state: 'done' }
      ]
      historicalMessages.push(
        {
          id: userId,
          role: 'user',
          get parts() {
            partReadsByMessageId.set(userId, (partReadsByMessageId.get(userId) ?? 0) + 1)
            return userParts
          }
        },
        {
          id: assistantId,
          role: 'assistant',
          get parts() {
            partReadsByMessageId.set(assistantId, (partReadsByMessageId.get(assistantId) ?? 0) + 1)
            return assistantParts
          }
        }
      )
    }

    const activeUser: MicoUIMessage = {
      id: 'u-live',
      role: 'user',
      parts: [{ type: 'text', text: 'Stream now', state: 'done' }]
    }
    const receipts: readonly SteeringReceipt[] = [
      {
        id: 'steer-turn-2',
        sessionId: 'conversation-1',
        requestId: 'req-2',
        turnId: 'turn-2',
        turnOrdinal: 2,
        text: 'Keep it concise',
        status: 'applied'
      }
    ]

    const { rerender } = renderMessageList({
      isResponding: true,
      receipts,
      messages: [
        ...historicalMessages,
        activeUser,
        {
          id: 'a-live',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Token 1', state: 'streaming' }]
        }
      ]
    })

    const baselineReads = new Map(partReadsByMessageId)

    for (let step = 2; step <= 10; step += 1) {
      rerender(
        <ChatMessageList
          conversationId="conversation-1"
          isResponding
          receipts={receipts}
          messages={[
            ...historicalMessages,
            activeUser,
            {
              id: 'a-live',
              role: 'assistant',
              parts: [{ type: 'text', text: `Token ${step}`, state: 'streaming' }]
            }
          ]}
        />
      )
    }

    // Settled historical messages (including turn 2 with steering receipts) never re-read parts across 9 streaming frames.
    for (const [id, beforeCount] of baselineReads.entries()) {
      expect(partReadsByMessageId.get(id)).toBe(beforeCount)
    }
    expect(screen.getByText('Keep it concise')).toBeVisible()
    expect(screen.getAllByTestId('answer-content').at(-1)).toHaveTextContent('Token 10')
  })
})
