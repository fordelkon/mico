import type { TurnStreamEvent } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createCoalescedTurnEventSender,
  DEFAULT_TURN_COALESCE_MAX_CHARS,
  DEFAULT_TURN_COALESCE_WINDOW_MS,
  type EventSender,
  sendIpcEvent
} from './event-emitter'

function createFakeSender(initialDestroyed = false) {
  let destroyed = initialDestroyed
  const send = vi.fn<EventSender['send']>()
  const sender: EventSender = {
    isDestroyed: () => destroyed,
    send
  }
  return {
    sender,
    send,
    destroy: () => {
      destroyed = true
    }
  }
}

describe('sendIpcEvent', () => {
  it('user receives a push event when payload matches the contract, then it forwards to the sender', () => {
    const { sender, send } = createFakeSender()

    const delivered = sendIpcEvent(sender, IpcChannel.WindowControls_FocusChanged, true)

    expect(delivered).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(IpcChannel.WindowControls_FocusChanged, true)
  })

  it('user closes a window when main emits a push event, then destroyed senders are ignored safely', () => {
    const { sender, send } = createFakeSender(true)

    const delivered = sendIpcEvent(sender, IpcChannel.WindowControls_FocusChanged, true)

    expect(delivered).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('user is protected when main builds an invalid push payload, then malformed events are dropped', () => {
    const { sender, send } = createFakeSender()
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const delivered = sendIpcEvent(sender, IpcChannel.Sessions_TitleUpdated, {
        sessionId: '',
        title: ''
      })

      expect(delivered).toBe(false)
      expect(send).not.toHaveBeenCalled()
      expect(errorLog).toHaveBeenCalledOnce()
    } finally {
      errorLog.mockRestore()
    }
  })
})

describe('createCoalescedTurnEventSender', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('user streams consecutive text and reasoning deltas when within 16ms, then deltas coalesce per block', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const coalescer = createCoalescedTurnEventSender(sender, (event) => sent.push(event), {
      sessionId: 'session-1'
    })

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: 'Hel' }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: 'lo ' }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: 'world' }
    })

    expect(sent).toEqual([])
    vi.advanceTimersByTime(DEFAULT_TURN_COALESCE_WINDOW_MS - 1)
    expect(sent).toEqual([])

    vi.advanceTimersByTime(1)
    expect(sent).toEqual([
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: { type: 'text-delta', id: 't-1', delta: 'Hello world' }
      }
    ])

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'reasoning-delta', id: 'r-1', delta: 'Step ' }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'reasoning-delta', id: 'r-1', delta: 'one' }
    })

    vi.advanceTimersByTime(DEFAULT_TURN_COALESCE_WINDOW_MS)
    expect(sent).toEqual([
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: { type: 'text-delta', id: 't-1', delta: 'Hello world' }
      },
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: { type: 'reasoning-delta', id: 'r-1', delta: 'Step one' }
      }
    ])
  })

  it('user receives a burst of deltas when buffered text reaches 2048 chars, then it flushes eagerly', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const coalescer = createCoalescedTurnEventSender(sender, (event) => sent.push(event), {
      sessionId: 'session-1'
    })

    const half = 'a'.repeat(DEFAULT_TURN_COALESCE_MAX_CHARS / 2)
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: half }
    })
    expect(sent).toEqual([])

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: half }
    })
    expect(sent).toEqual([
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: { type: 'text-delta', id: 't-1', delta: half + half }
      }
    ])

    // Advancing timers afterward must not emit a duplicate chunk.
    vi.advanceTimersByTime(DEFAULT_TURN_COALESCE_WINDOW_MS * 2)
    expect(sent).toHaveLength(1)
  })

  it('user switches delta streams when part type, id, request, or metadata changes, then prior delta flushes first', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const coalescer = createCoalescedTurnEventSender(sender, (event) => sent.push(event), {
      sessionId: 'session-1'
    })

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'reasoning-delta', id: 'r-1', delta: 'Thinking...' }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: 'Answer' }
    })
    expect(sent).toEqual([
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: { type: 'reasoning-delta', id: 'r-1', delta: 'Thinking...' }
      }
    ])

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-2', delta: 'Second part' }
    })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: 'Answer' }
    })

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-2',
      chunk: { type: 'text-delta', id: 't-2', delta: 'Next request' }
    })
    expect(sent).toHaveLength(3)
    expect(sent[2]).toEqual({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-2', delta: 'Second part' }
    })

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-2',
      chunk: {
        type: 'text-delta',
        id: 't-2',
        delta: 'Tagged',
        providerMetadata: { google: { signature: 'sig-1' } }
      }
    })
    expect(sent).toHaveLength(5)
    expect(sent[3]).toEqual({
      type: 'chunk',
      requestId: 'req-2',
      chunk: { type: 'text-delta', id: 't-2', delta: 'Next request' }
    })
    expect(sent[4]).toEqual({
      type: 'chunk',
      requestId: 'req-2',
      chunk: {
        type: 'text-delta',
        id: 't-2',
        delta: 'Tagged',
        providerMetadata: { google: { signature: 'sig-1' } }
      }
    })
  })

  it.each([
    {
      label: 'tool call chunk',
      event: {
        type: 'chunk',
        requestId: 'req-1',
        chunk: {
          type: 'tool-input-available',
          toolCallId: 'call-1',
          toolName: 'read_file',
          input: { path: 'README.md' }
        }
      } satisfies TurnStreamEvent
    },
    {
      label: 'approval chunk',
      event: {
        type: 'chunk',
        requestId: 'req-1',
        chunk: {
          type: 'data-tool-permission',
          data: { approvalId: '00000000-0000-4000-8000-000000000001', state: 'pending' }
        }
      } satisfies TurnStreamEvent
    },
    {
      label: 'retry status event',
      event: {
        type: 'retry',
        requestId: 'req-1',
        attempt: 2,
        maxAttempts: 3,
        retryDelayMs: 500
      } satisfies TurnStreamEvent
    },
    {
      label: 'context measurement event',
      event: {
        type: 'context-measurement',
        requestId: 'req-1',
        measurement: {
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 120,
          contextWindow: 128_000
        }
      } satisfies TurnStreamEvent
    },
    {
      label: 'steering event',
      event: {
        type: 'steering',
        requestId: 'req-1',
        receipt: {
          id: 'steer-1',
          sessionId: 'session-1',
          requestId: 'req-1',
          turnId: 'turn-1',
          turnOrdinal: 1,
          text: 'Stop here',
          status: 'applied'
        }
      } satisfies TurnStreamEvent
    },
    {
      label: 'finish terminal event',
      event: { type: 'finish', requestId: 'req-1' } satisfies TurnStreamEvent
    },
    {
      label: 'error terminal event',
      event: {
        type: 'error',
        requestId: 'req-1',
        message: 'Stream failed'
      } satisfies TurnStreamEvent
    },
    {
      label: 'cancelled terminal event',
      event: { type: 'cancelled', requestId: 'req-1' } satisfies TurnStreamEvent
    }
  ])(
    'user receives a $label when deltas are buffered, then buffered text flushes strictly beforehand',
    ({ event }) => {
      const { sender } = createFakeSender()
      const sent: TurnStreamEvent[] = []
      const coalescer = createCoalescedTurnEventSender(sender, (item) => sent.push(item), {
        sessionId: 'session-1'
      })

      coalescer.emit({
        type: 'chunk',
        requestId: 'req-1',
        chunk: { type: 'text-delta', id: 't-1', delta: 'Partial ' }
      })
      coalescer.emit({
        type: 'chunk',
        requestId: 'req-1',
        chunk: { type: 'text-delta', id: 't-1', delta: 'reply' }
      })
      coalescer.emit(event)

      expect(sent).toEqual([
        {
          type: 'chunk',
          requestId: 'req-1',
          chunk: { type: 'text-delta', id: 't-1', delta: 'Partial reply' }
        },
        event
      ])

      vi.advanceTimersByTime(DEFAULT_TURN_COALESCE_WINDOW_MS * 2)
      expect(sent).toHaveLength(2)
    }
  )

  it('user destroys a window or disposes the coalescer when deltas are buffered, then pending timers drop safely', () => {
    const first = createFakeSender()
    const firstSent: TurnStreamEvent[] = []
    const firstCoalescer = createCoalescedTurnEventSender(first.sender, (item) =>
      firstSent.push(item)
    )

    firstCoalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: 'Buffered' }
    })
    first.destroy()
    vi.advanceTimersByTime(DEFAULT_TURN_COALESCE_WINDOW_MS)
    firstCoalescer.emit({ type: 'finish', requestId: 'req-1' })
    expect(firstSent).toEqual([])

    const second = createFakeSender()
    const secondSent: TurnStreamEvent[] = []
    const secondCoalescer = createCoalescedTurnEventSender(second.sender, (item) =>
      secondSent.push(item)
    )

    secondCoalescer.emit({
      type: 'chunk',
      requestId: 'req-2',
      chunk: { type: 'text-delta', id: 't-1', delta: 'Flushed manually' }
    })
    secondCoalescer.flush()
    expect(secondSent).toHaveLength(1)

    secondCoalescer.emit({
      type: 'chunk',
      requestId: 'req-2',
      chunk: { type: 'text-delta', id: 't-1', delta: 'Discarded on dispose' }
    })
    secondCoalescer.dispose()
    vi.advanceTimersByTime(DEFAULT_TURN_COALESCE_WINDOW_MS)
    secondCoalescer.emit({ type: 'finish', requestId: 'req-2' })
    expect(secondSent).toHaveLength(1)
  })
})
