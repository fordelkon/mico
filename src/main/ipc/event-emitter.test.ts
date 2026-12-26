import type { TurnStreamEvent } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { SubagentIpcEvent } from '@shared/ipc/schemas/agents'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CODE_MODE_CONSOLE_MAX_CHUNK_CHARS,
  createCoalescedSubagentEventSender,
  createCoalescedTurnEventSender,
  DEFAULT_SUBAGENT_COALESCE_MAX_CHARS,
  DEFAULT_SUBAGENT_COALESCE_WINDOW_MS,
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

  it('user streams code-mode console chunks when structural code-mode events arrive, then console coalesces and flushes beforehand', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const coalescer = createCoalescedTurnEventSender(sender, (item) => sent.push(item), {
      sessionId: 'session-1'
    })

    coalescer.emit({
      type: 'code-mode',
      requestId: 'req-1',
      event: {
        type: 'console',
        toolCallId: 'cm-1',
        epoch: 1,
        stream: 'stdout',
        chunk: 'line 1\n',
        timestamp: 100
      }
    })
    coalescer.emit({
      type: 'code-mode',
      requestId: 'req-1',
      event: {
        type: 'console',
        toolCallId: 'cm-1',
        epoch: 1,
        stream: 'stdout',
        chunk: 'line 2\n',
        timestamp: 105
      }
    })
    expect(sent).toEqual([])

    // Switching stream flushes stdout before buffering stderr.
    coalescer.emit({
      type: 'code-mode',
      requestId: 'req-1',
      event: {
        type: 'console',
        toolCallId: 'cm-1',
        epoch: 1,
        stream: 'stderr',
        chunk: 'warn\n',
        timestamp: 110
      }
    })
    expect(sent).toEqual([
      {
        type: 'code-mode',
        requestId: 'req-1',
        event: {
          type: 'console',
          toolCallId: 'cm-1',
          epoch: 1,
          stream: 'stdout',
          chunk: 'line 1\nline 2\n',
          timestamp: 105
        }
      }
    ])

    // Structural code-mode event flushes stderr strictly beforehand.
    const completedEvent: TurnStreamEvent = {
      type: 'code-mode',
      requestId: 'req-1',
      event: {
        type: 'completed',
        toolCallId: 'cm-1',
        epoch: 1,
        phase: 'completed',
        metrics: {
          runtimeKind: 'quickjs',
          epochsRun: 1,
          rpcCalls: 1,
          liveRpcCalls: 1,
          replayedRpcCalls: 0,
          blockedRpcCalls: 0,
          durationMs: 25,
          consoleBytes: 19,
          consoleTruncated: false,
          rawResultBytes: 10,
          selectedResultBytes: 10
        },
        timestamp: 120
      }
    }
    coalescer.emit(completedEvent)

    expect(sent).toEqual([
      sent[0],
      {
        type: 'code-mode',
        requestId: 'req-1',
        event: {
          type: 'console',
          toolCallId: 'cm-1',
          epoch: 1,
          stream: 'stderr',
          chunk: 'warn\n',
          timestamp: 110
        }
      },
      completedEvent
    ])

    // Coalescing never exceeds the 16 KiB console schema chunk ceiling.
    const hugeChunk = 'z'.repeat(CODE_MODE_CONSOLE_MAX_CHUNK_CHARS - 10)
    const highCap = createCoalescedTurnEventSender(sender, (item) => sent.push(item), {
      sessionId: 'session-1',
      maxChars: CODE_MODE_CONSOLE_MAX_CHUNK_CHARS * 2
    })
    const beforeCount = sent.length
    highCap.emit({
      type: 'code-mode',
      requestId: 'req-1',
      event: {
        type: 'console',
        toolCallId: 'cm-2',
        epoch: 1,
        stream: 'stdout',
        chunk: hugeChunk,
        timestamp: 200
      }
    })
    highCap.emit({
      type: 'code-mode',
      requestId: 'req-1',
      event: {
        type: 'console',
        toolCallId: 'cm-2',
        epoch: 1,
        stream: 'stdout',
        chunk: '0123456789EXTRA',
        timestamp: 205
      }
    })
    highCap.flush()
    expect(sent.slice(beforeCount)).toHaveLength(2)
  })
})

describe('createCoalescedSubagentEventSender', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('user streams consecutive subagent deltas when within 16ms, then matching keys coalesce and bursts flush at 2048 chars', () => {
    const { sender } = createFakeSender()
    const sent: SubagentIpcEvent[] = []
    const coalescer = createCoalescedSubagentEventSender(sender, (event) => sent.push(event))

    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      stream: 'text',
      step: 1,
      delta: 'Scanning ',
      timestamp: 1_000
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      stream: 'text',
      step: 1,
      delta: 'files...',
      timestamp: 1_005
    })

    expect(sent).toEqual([])
    vi.advanceTimersByTime(DEFAULT_SUBAGENT_COALESCE_WINDOW_MS - 1)
    expect(sent).toEqual([])

    vi.advanceTimersByTime(1)
    expect(sent).toEqual([
      {
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'srun-1',
        workerId: 'worker-1',
        stream: 'text',
        step: 1,
        delta: 'Scanning files...',
        timestamp: 1_005
      }
    ])

    const half = 'b'.repeat(DEFAULT_SUBAGENT_COALESCE_MAX_CHARS / 2)
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      stream: 'text',
      step: 1,
      delta: half,
      timestamp: 1_020
    })
    expect(sent).toHaveLength(1)

    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      stream: 'text',
      step: 1,
      delta: half,
      timestamp: 1_025
    })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      stream: 'text',
      step: 1,
      delta: half + half,
      timestamp: 1_025
    })

    vi.advanceTimersByTime(DEFAULT_SUBAGENT_COALESCE_WINDOW_MS * 2)
    expect(sent).toHaveLength(2)
  })

  it('user switches subagent delta keys when session, run, stream, or step changes, then prior delta flushes strictly first', () => {
    const { sender } = createFakeSender()
    const sent: SubagentIpcEvent[] = []
    const coalescer = createCoalescedSubagentEventSender(sender, (event) => sent.push(event))

    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      stream: 'reasoning',
      step: 1,
      delta: 'Thought 1',
      timestamp: 100
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      stream: 'text',
      step: 1,
      delta: 'Answer 1',
      timestamp: 101
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      stream: 'text',
      step: 2,
      delta: 'Answer 2',
      timestamp: 102
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-2',
      stream: 'text',
      step: 2,
      delta: 'Other worker',
      timestamp: 103
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-2',
      subagentRunId: 'srun-2',
      stream: 'text',
      step: 2,
      delta: 'Other session',
      timestamp: 104
    })
    coalescer.flush()

    expect(
      sent.map((frame) => (frame.type === 'subagent.delta' ? frame.delta : frame.type))
    ).toEqual(['Thought 1', 'Answer 1', 'Answer 2', 'Other worker', 'Other session'])
  })

  it.each([
    {
      label: 'subagent.upsert frame',
      frame: {
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: {
          runId: 'srun-1',
          sessionId: 'session-1',
          workerId: 'worker-1',
          role: 'explorer',
          task: 'Inspect files',
          state: 'completed',
          contextMode: 'isolated',
          isolationMode: 'shared-readonly',
          sandboxMode: 'read-only',
          approvalMode: 'ask',
          delegationDepth: 1,
          budget: {
            stepsUsed: 1,
            maxSteps: 6,
            toolCallsUsed: 2,
            maxToolCalls: 16,
            inputTokensUsed: 500,
            maxInputTokens: 48_000,
            elapsedMs: 120,
            timeoutMs: 120_000
          },
          usage: {
            inputTokens: 500,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 80,
            reasoningTokens: 0,
            totalTokens: 580,
            stepsWithUsage: 1
          },
          createdAt: 100,
          updatedAt: 220,
          finishedAt: 220
        }
      } satisfies SubagentIpcEvent
    },
    {
      label: 'subagent.event frame',
      frame: {
        type: 'subagent.event',
        sessionId: 'session-1',
        event: {
          id: 'evt-1',
          runId: 'srun-1',
          sessionId: 'session-1',
          workerId: 'worker-1',
          role: 'explorer',
          kind: 'completed',
          state: 'completed',
          message: 'Finished inspection',
          timestamp: 220
        }
      } satisfies SubagentIpcEvent
    },
    {
      label: 'subagent.removed frame',
      frame: {
        type: 'subagent.removed',
        sessionId: 'session-1',
        subagentRunId: 'srun-1',
        reason: 'Session deleted'
      } satisfies SubagentIpcEvent
    }
  ])(
    'user receives a $label when subagent deltas are buffered, then deltas flush strictly beforehand',
    ({ frame }) => {
      const { sender } = createFakeSender()
      const sent: SubagentIpcEvent[] = []
      const coalescer = createCoalescedSubagentEventSender(sender, (event) => sent.push(event))

      coalescer.emit({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'srun-1',
        stream: 'text',
        step: 0,
        delta: 'Part A ',
        timestamp: 100
      })
      coalescer.emit({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'srun-1',
        stream: 'text',
        step: 0,
        delta: 'Part B',
        timestamp: 105
      })
      coalescer.emit(frame)

      expect(sent).toEqual([
        {
          type: 'subagent.delta',
          sessionId: 'session-1',
          subagentRunId: 'srun-1',
          stream: 'text',
          step: 0,
          delta: 'Part A Part B',
          timestamp: 105
        },
        frame
      ])

      vi.advanceTimersByTime(DEFAULT_SUBAGENT_COALESCE_WINDOW_MS * 2)
      expect(sent).toHaveLength(2)
    }
  )

  it('user destroys a window or disposes the subagent coalescer when deltas are pending, then buffered timers drop safely', () => {
    const first = createFakeSender()
    const firstSent: SubagentIpcEvent[] = []
    const firstCoalescer = createCoalescedSubagentEventSender(first.sender, (event) =>
      firstSent.push(event)
    )

    firstCoalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      stream: 'text',
      step: 0,
      delta: 'Pending',
      timestamp: 100
    })
    first.destroy()
    vi.advanceTimersByTime(DEFAULT_SUBAGENT_COALESCE_WINDOW_MS)
    firstCoalescer.emit({
      type: 'subagent.removed',
      sessionId: 'session-1',
      subagentRunId: 'srun-1'
    })
    expect(firstSent).toEqual([])

    const second = createFakeSender()
    const secondSent: SubagentIpcEvent[] = []
    const secondCoalescer = createCoalescedSubagentEventSender(second.sender, (event) =>
      secondSent.push(event)
    )

    secondCoalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-2',
      stream: 'stdout',
      step: 1,
      delta: 'Flushed',
      timestamp: 100
    })
    secondCoalescer.flush()
    expect(secondSent).toHaveLength(1)

    secondCoalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-2',
      stream: 'stdout',
      step: 1,
      delta: 'Dropped on dispose',
      timestamp: 110
    })
    secondCoalescer.dispose()
    vi.advanceTimersByTime(DEFAULT_SUBAGENT_COALESCE_WINDOW_MS)
    secondCoalescer.emit({
      type: 'subagent.removed',
      sessionId: 'session-1',
      subagentRunId: 'srun-2'
    })
    expect(secondSent).toHaveLength(1)
  })
})
