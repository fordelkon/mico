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

  it('user streams delta frames when NODE_ENV is production, then valid frames take the fast path and malformed frames are dropped', () => {
    const prevEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { sender, send } = createFakeSender()
      expect(
        sendIpcEvent(sender, IpcChannel.Chat_TurnEvent, {
          type: 'chunk',
          requestId: 'req-prod-1',
          chunk: { type: 'text-delta', id: 'part-1', delta: 'fast token' }
        })
      ).toBe(true)
      expect(
        sendIpcEvent(sender, IpcChannel.Agents_Event, {
          type: 'subagent.delta',
          sessionId: 'session-1',
          subagentRunId: 'srun-1',
          workerId: 'worker-1',
          stream: 'text',
          step: 1,
          delta: 'fast subagent token',
          timestamp: 100
        })
      ).toBe(true)
      expect(send).toHaveBeenCalledTimes(2)

      // Malformed frames fall back to Zod validation and are dropped safely.
      expect(
        sendIpcEvent(sender, IpcChannel.Chat_TurnEvent, {
          type: 'chunk',
          requestId: '',
          chunk: { type: 'text-delta', id: '', delta: 'bad' }
        })
      ).toBe(false)
      expect(send).toHaveBeenCalledTimes(2)
    } finally {
      process.env.NODE_ENV = prevEnv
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

  const text = {
    type: 'chunk',
    requestId: 'req-1',
    chunk: { type: 'text-delta', id: 'part-1', delta: 'Answer' }
  } as const
  const consoleFrame = {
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
  } as const

  it.each([
    {
      field: 'part type',
      first: text,
      next: { ...text, chunk: { ...text.chunk, type: 'reasoning-delta' } }
    },
    { field: 'part ID', first: text, next: { ...text, chunk: { ...text.chunk, id: 'part-2' } } },
    { field: 'request ID', first: text, next: { ...text, requestId: 'req-2' } },
    {
      field: 'tool call ID',
      first: consoleFrame,
      next: { ...consoleFrame, event: { ...consoleFrame.event, toolCallId: 'cm-2' } }
    },
    {
      field: 'epoch',
      first: consoleFrame,
      next: { ...consoleFrame, event: { ...consoleFrame.event, epoch: 2 } }
    }
  ] as const)(
    'user switches streams when the $field changes, then the prior frame flushes first',
    ({ first, next }) => {
      const { sender } = createFakeSender()
      const sent: TurnStreamEvent[] = []
      const coalescer = createCoalescedTurnEventSender(sender, (event) => sent.push(event))
      coalescer.emit(first)
      coalescer.emit(next)
      expect(sent).toEqual([first])
      coalescer.flush()
      expect(sent).toEqual([first, next])
    }
  )

  it('user receives text when metadata arrives, then the tagged frame follows immediately', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const coalescer = createCoalescedTurnEventSender(sender, (event) => sent.push(event))
    const tagged = {
      ...text,
      chunk: {
        ...text.chunk,
        delta: 'Tagged',
        providerMetadata: { google: { signature: 'sig-1' } }
      }
    }
    coalescer.emit(text)
    coalescer.emit(tagged)
    expect(sent).toEqual([text, tagged])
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

    coalescer.emit(consoleFrame)
    coalescer.emit({
      ...consoleFrame,
      event: { ...consoleFrame.event, chunk: 'line 2\n', timestamp: 105 }
    })
    expect(sent).toEqual([])

    const stdout = {
      ...consoleFrame,
      event: { ...consoleFrame.event, chunk: 'line 1\nline 2\n', timestamp: 105 }
    }
    const stderr = {
      ...consoleFrame,
      event: { ...consoleFrame.event, stream: 'stderr', chunk: 'warn\n', timestamp: 110 }
    } as const
    coalescer.emit(stderr)
    expect(sent).toEqual([stdout])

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
    expect(sent).toEqual([stdout, stderr, completedEvent])
  })

  it('user streams console output when merging would exceed 16 KiB, then both frames remain intact', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const highCap = createCoalescedTurnEventSender(sender, (item) => sent.push(item), {
      maxChars: CODE_MODE_CONSOLE_MAX_CHUNK_CHARS * 2
    })
    const huge = {
      ...consoleFrame,
      event: { ...consoleFrame.event, chunk: 'z'.repeat(CODE_MODE_CONSOLE_MAX_CHUNK_CHARS - 1) }
    }
    highCap.emit(huge)
    highCap.emit(consoleFrame)
    highCap.flush()
    expect(sent).toEqual([huge, consoleFrame])
  })

  it('user streams tool output when a merge would exceed the limit, then both chunks arrive', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const coalescer = createCoalescedTurnEventSender(sender, (item) => sent.push(item))
    const frame = (delta: string): TurnStreamEvent => ({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-1', toolName: 'Bash', stream: 'stdout', delta }
      }
    })
    const first = frame('x')
    const second = frame('y'.repeat(65_536))
    coalescer.emit(first)
    coalescer.emit(second)
    coalescer.flush()
    expect(sent).toHaveLength(2)
    expect(sent).toEqual([first, second])
  })

  it('user streams tool output deltas when a command runs, then matching chunks coalesce and flush on settlement', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const coalescer = createCoalescedTurnEventSender(sender, (item) => sent.push(item), {
      sessionId: 'session-1'
    })

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-1', toolName: 'Bash', stream: 'stdout', delta: 'line 1\n' }
      }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-1', toolName: 'Bash', stream: 'stdout', delta: 'line 2\n' }
      }
    })
    expect(sent).toEqual([])

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-1', toolName: 'Bash', stream: 'stderr', delta: 'warn\n' }
      }
    })
    expect(sent).toEqual([
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: {
          type: 'data-tool-output-delta',
          data: {
            toolCallId: 'tc-1',
            toolName: 'Bash',
            stream: 'stdout',
            delta: 'line 1\nline 2\n'
          }
        }
      }
    ])

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'tool-output-available', toolCallId: 'tc-1', output: 'done' }
    })
    expect(sent).toHaveLength(3)
    expect(sent[1]).toEqual({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-1', toolName: 'Bash', stream: 'stderr', delta: 'warn\n' }
      }
    })
    expect(sent[2]).toEqual({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'tool-output-available', toolCallId: 'tc-1', output: 'done' }
    })
  })

  it('user runs parallel tools and code-mode console when streaming text, then independent buckets coalesce without cross-flushing', () => {
    const { sender } = createFakeSender()
    const sent: TurnStreamEvent[] = []
    const coalescer = createCoalescedTurnEventSender(sender, (item) => sent.push(item), {
      sessionId: 'session-1'
    })

    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: 'Thinking ' }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-1', toolName: 'Bash', stream: 'stdout', delta: 'build-1 ' }
      }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-2', toolName: 'Bash', stream: 'stdout', delta: 'test-1 ' }
      }
    })
    coalescer.emit(consoleFrame)
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: { type: 'text-delta', id: 't-1', delta: 'deeply' }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-1', toolName: 'Bash', stream: 'stdout', delta: 'build-2' }
      }
    })
    coalescer.emit({
      type: 'chunk',
      requestId: 'req-1',
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'tc-2', toolName: 'Bash', stream: 'stdout', delta: 'test-2' }
      }
    })
    coalescer.emit({
      ...consoleFrame,
      event: { ...consoleFrame.event, chunk: 'line 2\n', timestamp: 108 }
    })

    // None of the 4 concurrent stream buckets flushed prematurely during interleaving.
    expect(sent).toEqual([])

    vi.advanceTimersByTime(DEFAULT_TURN_COALESCE_WINDOW_MS)
    expect(sent).toEqual([
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: { type: 'text-delta', id: 't-1', delta: 'Thinking deeply' }
      },
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: {
          type: 'data-tool-output-delta',
          data: { toolCallId: 'tc-1', toolName: 'Bash', stream: 'stdout', delta: 'build-1 build-2' }
        }
      },
      {
        type: 'chunk',
        requestId: 'req-1',
        chunk: {
          type: 'data-tool-output-delta',
          data: { toolCallId: 'tc-2', toolName: 'Bash', stream: 'stdout', delta: 'test-1 test-2' }
        }
      },
      {
        ...consoleFrame,
        event: { ...consoleFrame.event, chunk: 'line 1\nline 2\n', timestamp: 108 }
      }
    ])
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

  it.each([
    { field: 'worker', change: { workerId: 'worker-2' } },
    { field: 'toolCallId', change: { toolCallId: 'tc-2' } },
    { field: 'stream', change: { stream: 'reasoning' } },
    { field: 'step', change: { step: 2 } }
  ] as const)(
    'user receives a subagent delta when the $field changes within the same run, then the prior frame flushes first',
    ({ change }) => {
      const { sender } = createFakeSender()
      const sent: SubagentIpcEvent[] = []
      const coalescer = createCoalescedSubagentEventSender(sender, (event) => sent.push(event))
      const first = {
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'srun-1',
        workerId: 'worker-1',
        toolCallId: 'tc-1',
        stream: 'text',
        step: 1,
        delta: 'First',
        timestamp: 100
      } as const
      const next = { ...first, ...change, delta: 'Next', timestamp: 101 }
      coalescer.emit(first)
      coalescer.emit(next)
      expect(sent).toEqual([first])
      coalescer.flush()
      expect(sent).toEqual([first, next])
    }
  )

  it('user streams preview deltas when tool calls switch in one run, then only matching toolCallIds coalesce', () => {
    const { sender } = createFakeSender()
    const sent: SubagentIpcEvent[] = []
    const coalescer = createCoalescedSubagentEventSender(sender, (event) => sent.push(event))

    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      toolCallId: 'tc-1',
      stream: 'preview',
      step: 1,
      delta: 'Part A ',
      timestamp: 100
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      toolCallId: 'tc-1',
      stream: 'preview',
      step: 1,
      delta: 'Part B',
      timestamp: 102
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      toolCallId: 'tc-2',
      stream: 'preview',
      step: 1,
      delta: 'Other tool',
      timestamp: 104
    })

    expect(sent).toEqual([
      {
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'srun-1',
        workerId: 'worker-1',
        toolCallId: 'tc-1',
        stream: 'preview',
        step: 1,
        delta: 'Part A Part B',
        timestamp: 102
      }
    ])

    vi.advanceTimersByTime(DEFAULT_SUBAGENT_COALESCE_WINDOW_MS)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      toolCallId: 'tc-2',
      stream: 'preview',
      step: 1,
      delta: 'Other tool',
      timestamp: 104
    })
  })

  it('user runs concurrent subagents across runs or sessions when deltas interleave, then each run coalesces independently', () => {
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
      delta: 'A1 ',
      timestamp: 100
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-2',
      workerId: 'worker-2',
      stream: 'text',
      step: 1,
      delta: 'B1 ',
      timestamp: 101
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-2',
      subagentRunId: 'srun-1',
      workerId: 'worker-3',
      stream: 'text',
      step: 1,
      delta: 'C1',
      timestamp: 102
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      stream: 'text',
      step: 1,
      delta: 'A2',
      timestamp: 103
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-2',
      workerId: 'worker-2',
      stream: 'text',
      step: 1,
      delta: 'B2',
      timestamp: 104
    })

    expect(sent).toEqual([])
    vi.advanceTimersByTime(DEFAULT_SUBAGENT_COALESCE_WINDOW_MS)
    expect(sent).toEqual([
      {
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'srun-1',
        workerId: 'worker-1',
        stream: 'text',
        step: 1,
        delta: 'A1 A2',
        timestamp: 103
      },
      {
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'srun-2',
        workerId: 'worker-2',
        stream: 'text',
        step: 1,
        delta: 'B1 B2',
        timestamp: 104
      },
      {
        type: 'subagent.delta',
        sessionId: 'session-2',
        subagentRunId: 'srun-1',
        workerId: 'worker-3',
        stream: 'text',
        step: 1,
        delta: 'C1',
        timestamp: 102
      }
    ])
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

  it('user receives a subagent milestone when siblings stream, then only that run flushes', () => {
    const { sender } = createFakeSender()
    const sent: SubagentIpcEvent[] = []
    const transformCalls: string[] = []
    const coalescer = createCoalescedSubagentEventSender(sender, (event) => sent.push(event), {
      transformDelta: (delta) => {
        transformCalls.push(delta)
        return delta.replaceAll('SECRET_TOKEN', '[REDACTED]')
      }
    })

    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'w-1',
      stream: 'text',
      step: 1,
      delta: 'key=SECRET_',
      timestamp: 100
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-2',
      workerId: 'w-2',
      stream: 'text',
      step: 1,
      delta: 'Sibling part 1 ',
      timestamp: 101
    })
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'w-1',
      stream: 'text',
      step: 1,
      delta: 'TOKEN',
      timestamp: 102
    })

    // Milestone for srun-1 flushes ONLY srun-1; srun-2 stays buffered!
    coalescer.emit({
      type: 'subagent.event',
      sessionId: 'session-1',
      event: {
        id: 'evt-srun-1',
        runId: 'srun-1',
        sessionId: 'session-1',
        workerId: 'w-1',
        role: 'explorer',
        kind: 'completed',
        state: 'completed',
        timestamp: 105
      }
    })

    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({
      type: 'subagent.delta',
      subagentRunId: 'srun-1',
      delta: 'key=[REDACTED]'
    })
    expect(sent[1]).toMatchObject({ type: 'subagent.event' })
    expect(transformCalls).toEqual(['key=SECRET_TOKEN'])

    // srun-2 continues coalescing undisturbed until the 16ms window expires.
    coalescer.emit({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-2',
      workerId: 'w-2',
      stream: 'text',
      step: 1,
      delta: 'part 2',
      timestamp: 108
    })
    expect(sent).toHaveLength(2)

    vi.advanceTimersByTime(DEFAULT_SUBAGENT_COALESCE_WINDOW_MS)
    expect(sent).toHaveLength(3)
    expect(sent[2]).toMatchObject({
      type: 'subagent.delta',
      subagentRunId: 'srun-2',
      delta: 'Sibling part 1 part 2'
    })
  })
})
