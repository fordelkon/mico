import type { ThinkingSelection } from '@mico/protocol'
import {
  flushToolOutputNotifications,
  getCodeModeRun,
  getToolLiveOutput,
  resetCodeModeStoreForTests,
  resetToolOutputStoreForTests
} from '@renderer/stores'
import { FakeChatAPI } from '@renderer/test/fake-chat-api'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { ChatAPI } from '@shared/ipc/contracts'
import type { ChatTransport } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ApprovalTransportEvent, ElectronChatTransport } from './electron-chat-transport'

function createTransport(getThinkingEffort: () => ThinkingSelection = () => 'default') {
  const api = new FakeChatAPI()
  const transport = new ElectronChatTransport(api, {
    sessionId: 'conversation-1',
    getRetryRunId: () => 'failed-run',
    getThinkingEffort
  })
  return { api, transport }
}

const requestId = '00000000-0000-4000-8000-000000000001'
const sendOptions: Parameters<ChatTransport<MicoUIMessage>['sendMessages']>[0] = {
  abortSignal: undefined,
  chatId: 'conversation-1',
  messageId: undefined,
  messages: [
    {
      id: 'user-1',
      role: 'user',
      parts: [{ type: 'text', text: 'Hello' }]
    }
  ],
  trigger: 'submit-message'
}

beforeEach(() => {
  // SAFETY: request ids must be deterministic for the tests to assert the exact IPC payloads.
  vi.spyOn(crypto, 'randomUUID').mockReturnValue(requestId)
})

afterEach(() => {
  resetCodeModeStoreForTests()
  resetToolOutputStoreForTests()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('ElectronChatTransport', () => {
  it.each(['finish', 'error', 'cancelled'] as const)(
    'user streams tool approvals and settlement when a turn ends with %s, then transport emits permission, settlement, and clear events',
    async (type) => {
      const api = new FakeChatAPI()
      const events: ApprovalTransportEvent[] = []
      const transport = new ElectronChatTransport(api, {
        sessionId: 'conversation-1',
        getThinkingEffort: () => 'default',
        onApproval: (event) => events.push(event)
      })
      const reader = (await transport.sendMessages(sendOptions)).getReader()
      const firstId = '00000000-0000-4000-8000-000000000002'
      const firstPermission = {
        approvalId: firstId,
        toolCallId: 'shared-parent',
        toolName: 'Read',
        cwd: '/project',
        reason: 'Review access',
        input: {},
        state: 'pending' as const
      }
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'data-tool-permission', id: firstId, data: firstPermission }
      })
      await expect(reader.read()).resolves.toEqual({
        done: false,
        value: { type: 'data-tool-permission', id: firstId, data: firstPermission }
      })
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'tool-output-available', toolCallId: 'call-available', output: 'ok' }
      })
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'tool-output-error', toolCallId: 'call-error', errorText: 'boom' }
      })
      api.emit({
        type: 'chunk',
        requestId,
        chunk: { type: 'tool-output-denied', toolCallId: 'call-denied' }
      })
      api.emit(
        type === 'error' ? { type, requestId, message: 'Disconnected' } : { type, requestId }
      )

      expect(events).toEqual([
        { type: 'permission', data: firstPermission },
        { type: 'tool-settled', toolCallId: 'call-available' },
        { type: 'tool-settled', toolCallId: 'call-error' },
        { type: 'tool-settled', toolCallId: 'call-denied' },
        { type: 'clear' }
      ])
    }
  )

  it('user receives a context observation when waiting, then stream lifecycle stays pending', async () => {
    const api = new FakeChatAPI()
    const observed: number[] = []
    const statuses: string[] = []
    const transport = new ElectronChatTransport(api, {
      sessionId: 'conversation-1',
      getThinkingEffort: () => 'default',
      onContextMeasurement: (measurement) => observed.push(measurement.estimatedInputTokens),
      onStatusChange: (status) => statuses.push(status.type)
    })
    const reader = (await transport.sendMessages(sendOptions)).getReader()
    let settled = false
    const read = reader.read().then((value) => {
      settled = true
      return value
    })
    const measurement = { policyId: 'unicode-heuristic-v1' as const, estimatedInputTokens: 42 }
    api.emit({ type: 'context-measurement', requestId: 'stale', measurement })
    api.emit({ type: 'context-measurement', requestId, measurement })
    await Promise.resolve()
    expect(observed).toEqual([42])
    expect(statuses).toEqual([])
    expect(settled).toBe(false)
    api.emit({ type: 'finish', requestId })
    await expect(read).resolves.toEqual({ done: true, value: undefined })
    api.emit({ type: 'context-measurement', requestId, measurement })
    expect(observed).toEqual([42])
  })

  it('user receives live code-mode turn events when RunCode executes, then events route to the store without closing the stream', async () => {
    const { api, transport } = createTransport()
    const reader = (await transport.sendMessages(sendOptions)).getReader()
    const readPromise = reader.read()

    api.emit({
      type: 'code-mode',
      requestId: 'other-request',
      event: {
        type: 'epoch_start',
        toolCallId: 'tc-ignored',
        epoch: 1,
        phase: 'running',
        timestamp: 100
      }
    })
    expect(getCodeModeRun('tc-ignored')).toBeUndefined()

    api.emit({
      type: 'code-mode',
      requestId,
      event: {
        type: 'inner_call',
        toolCallId: 'tc-run-code-1',
        epoch: 1,
        call: {
          seq: 1,
          toolCallId: 'inner-1',
          namespace: 'ws',
          method: 'read',
          toolName: 'Read',
          status: 'completed',
          startedAt: 100,
          finishedAt: 120,
          durationMs: 20
        },
        timestamp: 120
      }
    })
    expect(getCodeModeRun('tc-run-code-1')?.innerCalls).toHaveLength(1)
    expect(getCodeModeRun('tc-run-code-1')?.innerCalls[0]).toMatchObject({
      toolName: 'Read',
      status: 'completed',
      durationMs: 20
    })

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: 'Done' }
    })
    api.emit({ type: 'finish', requestId })

    await expect(readPromise).resolves.toEqual({
      done: false,
      value: { type: 'text-delta', id: 'part-1', delta: 'Done' }
    })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
  })
  it('user configures sandbox and approval modes when sending, then TurnStartRequest includes both modes', async () => {
    const api = new FakeChatAPI()
    const transport = new ElectronChatTransport(api, {
      sessionId: 'conversation-1',
      getThinkingEffort: () => 'default',
      getExecutionModes: () => ({ sandboxMode: 'workspace-write', approvalMode: 'auto' })
    })
    const stream = await transport.sendMessages(sendOptions)
    expect(api.startedRequests[0]).toMatchObject({
      sandboxMode: 'workspace-write',
      approvalMode: 'auto'
    })
    await stream.cancel()
  })

  it('user receives an approval chunk with grant, containment, and classifier rationale when streaming, then decoder preserves governance metadata', async () => {
    const api = new FakeChatAPI()
    const events: ApprovalTransportEvent[] = []
    const transport = new ElectronChatTransport(api, {
      sessionId: 'conversation-1',
      getThinkingEffort: () => 'default',
      onApproval: (event) => events.push(event)
    })
    const reader = (await transport.sendMessages(sendOptions)).getReader()
    const approvalId = '00000000-0000-4000-8000-000000000005'
    api.emit({
      type: 'subagent',
      requestId,
      event: {
        type: 'output_delta',
        runId: 'worker-run',
        workerId: 'w1',
        delta: 'Working',
        timestamp: 1
      }
    })
    expect(api.unsubscribeCount).toBe(0)
    const richPermission = {
      approvalId,
      sourceSubagent: { subagentRunId: 'worker-run', workerId: 'w1', role: 'coder' },
      toolCallId: 'bash-gov-1',
      toolName: 'Bash',
      cwd: '/project',
      reason: 'Command requires review.',
      input: { command: 'pnpm test' },
      suggestedGrant: {
        scope: 'workspace' as const,
        matcherKind: 'bash_prefix' as const,
        matcherValue: 'pnpm test',
        label: 'Allow "pnpm test" in this workspace'
      },
      containment: {
        backend: 'seatbelt' as const,
        active: true,
        networkPolicy: 'deny' as const
      },
      classifierVerdict: {
        decision: 'escalate' as const,
        rationale: 'Command modifies test snapshots.'
      },
      state: 'pending' as const
    }
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'data-tool-permission', id: approvalId, data: richPermission }
    })
    api.emit({ type: 'finish', requestId })
    await reader.read()
    expect(events[0]).toEqual({ type: 'permission', data: richPermission })
  })
  it.each(['submit-message', 'regenerate-message'] as const)(
    'user invokes a skill when %s, then its identity and arguments reach the turn',
    async (trigger) => {
      const { api, transport } = createTransport()
      const invocation = {
        type: 'data-skill-invocation' as const,
        data: { skillId: 'review', name: 'review', arguments: 'check this' }
      }
      const stream = await transport.sendMessages({
        ...sendOptions,
        trigger,
        messages: [
          {
            id: 'user-1',
            role: 'user',
            parts: [{ type: 'text', text: '/skill:review check this' }, invocation]
          }
        ]
      })
      expect(api.startedRequests[0]?.userMessage.parts).toEqual([
        { type: 'text', text: '/skill:review check this' },
        invocation
      ])
      await stream.cancel()
    }
  )
  it.each(['submit-message', 'regenerate-message'] as const)(
    'user keeps attached documents when sending %s, then the request carries them',
    async (trigger) => {
      const { api, transport } = createTransport()
      const stream = await transport.sendMessages({
        ...sendOptions,
        trigger,
        messages: [
          {
            id: 'user-1',
            role: 'user',
            parts: [
              { type: 'text', text: 'Review this file.' },
              {
                type: 'data-document',
                data: { type: 'document', name: 'index.ts', text: 'export {}' }
              }
            ]
          }
        ]
      })

      expect(api.startedRequests[0]?.userMessage.parts).toEqual([
        { type: 'text', text: 'Review this file.' },
        { type: 'document', name: 'index.ts', text: 'export {}' }
      ])
      expect(api.startedRequests[0]?.source).toEqual(
        trigger === 'regenerate-message' ? { kind: 'retry', runId: 'failed-run' } : undefined
      )
      await stream.cancel()
    }
  )

  it('user sends a document-only message when there is no text, then only it is sent', async () => {
    const { api, transport } = createTransport()
    const stream = await transport.sendMessages({
      ...sendOptions,
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'data-document', data: { type: 'document', name: 'empty.ts', text: '' } }]
        }
      ]
    })
    expect(api.startedRequests[0]?.userMessage.parts).toEqual([
      { type: 'document', name: 'empty.ts', text: '' }
    ])
    await stream.cancel()
  })

  it('user sees the effort captured when sending, then later changes do not apply', async () => {
    let effort: ThinkingSelection = 'low'
    const { api, transport } = createTransport(() => effort)

    const stream = await transport.sendMessages(sendOptions)
    effort = 'high'

    expect(api.startedRequests[0]).toMatchObject({
      sessionId: 'conversation-1',
      thinkingEffort: 'low'
    })

    await stream.cancel()
  })

  it('user sends only the latest message when submitting, then prior ones stay out', async () => {
    const { api, transport } = createTransport()

    const stream = await transport.sendMessages({
      ...sendOptions,
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Previous prompt' }]
        },
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Previous answer' }]
        },
        {
          id: 'user-2',
          role: 'user',
          parts: [{ type: 'text', text: 'Current prompt' }]
        }
      ]
    })

    expect(api.startedRequests[0]).toEqual({
      sessionId: 'conversation-1',
      requestId,
      thinkingEffort: 'default',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Current prompt' }]
      }
    })

    await stream.cancel()
  })

  it('user receives chunks when the request streams, then the stream closes on finish', async () => {
    const { api, transport } = createTransport()
    const stream = await transport.sendMessages(sendOptions)
    const reader = stream.getReader()

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: 'Hi' }
    })
    api.emit({ type: 'finish', requestId })

    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'text-delta', id: 'part-1', delta: 'Hi' }
    })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
    expect(api.startedRequests).toEqual([
      {
        sessionId: 'conversation-1',
        requestId,
        userMessage: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
        thinkingEffort: 'default'
      }
    ])
    expect(api.unsubscribeCount).toBe(1)
  })

  it('user sees the stream close when cancelled, then the buffered chunk still arrives', async () => {
    const { api, transport } = createTransport()
    const stream = await transport.sendMessages(sendOptions)
    const reader = stream.getReader()

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: 'Partial' }
    })
    api.emit({ type: 'cancelled', requestId })

    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'text-delta', id: 'part-1', delta: 'Partial' }
    })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
    expect(api.unsubscribeCount).toBe(1)
  })

  it('user sees consecutive deltas flushed when streaming, then they arrive combined', async () => {
    vi.useFakeTimers()
    const { api, transport } = createTransport()
    const stream = await transport.sendMessages(sendOptions)
    const reader = stream.getReader()

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: 'Hel' }
    })
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: 'lo' }
    })

    await vi.advanceTimersByTimeAsync(16)

    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'text-delta', id: 'part-1', delta: 'Hello' }
    })

    api.emit({ type: 'finish', requestId })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
    expect(api.unsubscribeCount).toBe(1)
  })

  it('user receives a full batch when it is ready to flush, then later deltas wait', async () => {
    vi.useFakeTimers()
    const { api, transport } = createTransport()
    const stream = await transport.sendMessages(sendOptions)
    const reader = stream.getReader()
    const batch = 'x'.repeat(4 * 1024)

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: batch }
    })
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: 'y' }
    })

    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'text-delta', id: 'part-1', delta: batch }
    })

    api.emit({ type: 'finish', requestId })
    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'text-delta', id: 'part-1', delta: 'y' }
    })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
  })

  it('user gets a pending batch dropped when aborted, then the stream ends', async () => {
    vi.useFakeTimers()
    const { api, transport } = createTransport()
    const abortController = new AbortController()
    const stream = await transport.sendMessages({
      ...sendOptions,
      abortSignal: abortController.signal
    })
    const reader = stream.getReader()

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: 'Held back' }
    })
    abortController.abort()
    await vi.advanceTimersByTimeAsync(16)

    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
    expect(api.abortedRequestIds).toEqual([requestId])
    expect(api.unsubscribeCount).toBe(1)
  })

  it('user sees mismatched events ignored when IDs differ, then the stream stays open', async () => {
    const { api, transport } = createTransport(() => 'medium')
    const stream = await transport.sendMessages(sendOptions)
    const reader = stream.getReader()

    api.emit({
      type: 'chunk',
      requestId: 'request-2',
      chunk: { type: 'text-delta', id: 'part-2', delta: 'Ignored' }
    })
    api.emit({ type: 'finish', requestId: 'request-2' })

    const pendingRead = reader.read()
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 'part-1', delta: 'Accepted' }
    })
    api.emit({ type: 'finish', requestId })
    await expect(pendingRead).resolves.toEqual({
      done: false,
      value: { type: 'text-delta', id: 'part-1', delta: 'Accepted' }
    })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
    expect(api.unsubscribeCount).toBe(1)
  })

  it('user sees a safe error when the start fails, then the listener is released', async () => {
    const { api, transport } = createTransport()
    api.startTurn = vi.fn<ChatAPI['startTurn']>(async () => {
      throw new Error('sensitive IPC details')
    })
    const reader = (await transport.sendMessages(sendOptions)).getReader()

    await expect(reader.read()).rejects.toThrow('Unable to start chat. Please try again.')
    expect(api.unsubscribeCount).toBe(1)
  })

  it('user waits when a nested call needs approval, then progress tracks its parent until settlement', async () => {
    const { api, transport } = createTransport()
    const reader = (await transport.sendMessages(sendOptions)).getReader()
    const nestedCall = {
      toolCallId: 'child',
      toolName: 'Write',
      phase: 'paused_approval' as const
    }
    api.emit({
      type: 'chunk',
      requestId,
      chunk: {
        type: 'data-tool-output-delta',
        data: {
          toolCallId: 'parent',
          toolName: 'RunCode',
          stream: 'preview',
          delta: '',
          nestedCall
        }
      }
    })
    expect(getToolLiveOutput('parent')?.nestedCall).toEqual(nestedCall)
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'tool-output-available', toolCallId: 'parent', output: 'done' }
    })
    expect(getToolLiveOutput('parent')).toBeUndefined()
    api.emit({ type: 'finish', requestId })
    await expect(reader.read()).resolves.toMatchObject({ value: { type: 'tool-output-available' } })
    await expect(reader.read()).resolves.toMatchObject({ done: true })
  })

  it('user streams data-tool-output-delta chunks when a command runs, then output routes to tool-output-store and clears on settlement', async () => {
    const { api, transport } = createTransport()
    const reader = (await transport.sendMessages(sendOptions)).getReader()

    api.emit({
      type: 'chunk',
      requestId,
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'bash-1', toolName: 'Bash', stream: 'stdout', delta: 'hello ' }
      }
    })
    api.emit({
      type: 'chunk',
      requestId,
      chunk: {
        type: 'data-tool-output-delta',
        data: { toolCallId: 'bash-1', toolName: 'Bash', stream: 'stdout', delta: 'world\n' }
      }
    })
    flushToolOutputNotifications()

    expect(getToolLiveOutput('bash-1')).toMatchObject({
      stdout: 'hello world\n',
      lastStream: 'stdout',
      chunks: [{ stream: 'stdout', text: 'hello world\n' }]
    })

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'tool-output-available', toolCallId: 'bash-1', output: 'hello world\n' }
    })
    expect(getToolLiveOutput('bash-1')).toBeUndefined()

    api.emit({ type: 'finish', requestId })
    // data-tool-output-delta did not enter the AI SDK stream; only tool-output-available did.
    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'tool-output-available', toolCallId: 'bash-1', output: 'hello world\n' }
    })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
  })

  it('user streams reasoning deltas and retries when a turn runs, then reasoning coalesces and streaming status emits once per attempt', async () => {
    vi.useFakeTimers()
    const api = new FakeChatAPI()
    const statuses: unknown[] = []
    const transport = new ElectronChatTransport(api, {
      sessionId: 'conversation-1',
      getThinkingEffort: () => 'high',
      onStatusChange: (status) => statuses.push(status)
    })
    const reader = (await transport.sendMessages(sendOptions)).getReader()

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'reasoning-delta', id: 'r-1', delta: 'Think ' }
    })
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'reasoning-delta', id: 'r-1', delta: 'hard' }
    })
    await vi.advanceTimersByTimeAsync(16)
    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'reasoning-delta', id: 'r-1', delta: 'Think hard' }
    })

    api.emit({ type: 'retry', requestId, attempt: 2, maxAttempts: 3, retryDelayMs: 500 })
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'text-delta', id: 't-1', delta: 'Answer' }
    })
    api.emit({ type: 'finish', requestId })
    await reader.read()
    await reader.read()

    expect(statuses).toHaveLength(3)
    expect(statuses[0]).toEqual({ type: 'streaming' })
    expect(statuses[1]).toEqual({
      type: 'retrying',
      attempt: 2,
      maxAttempts: 3,
      retryDelayMs: 500
    })
    expect(statuses[2]).toBe(statuses[0])
  })

  it('user streams tool argument deltas when a tool call prepares, then deltas coalesce and flush before availability', async () => {
    vi.useFakeTimers()
    const { api, transport } = createTransport()
    const reader = (await transport.sendMessages(sendOptions)).getReader()

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'Write' }
    })
    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'Write' }
    })

    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: '{"file_path":' }
    })
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: '"src/a.ts",' }
    })

    await vi.advanceTimersByTimeAsync(16)
    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: {
        type: 'tool-input-delta',
        toolCallId: 'call-1',
        inputTextDelta: '{"file_path":"src/a.ts",'
      }
    })

    // Trailing buffered tool-input-delta must flush strictly before tool-input-available.
    api.emit({
      type: 'chunk',
      requestId,
      chunk: { type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: '"content":"ok"}' }
    })
    api.emit({
      type: 'chunk',
      requestId,
      chunk: {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'Write',
        input: { file_path: 'src/a.ts', content: 'ok' }
      }
    })
    api.emit({ type: 'finish', requestId })

    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: { type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: '"content":"ok"}' }
    })
    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'Write',
        input: { file_path: 'src/a.ts', content: 'ok' }
      }
    })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })
  })
})
