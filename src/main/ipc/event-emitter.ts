import type { CodeModeExecutionEvent, ToolOutputDeltaData, TurnStreamEvent } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import { type EventChannel, eventSchema, type IpcEventPayload } from '@shared/ipc/contracts'
import type { SubagentDeltaFrame, SubagentIpcEvent } from '@shared/ipc/schemas/agents'
import type { UIMessageChunk } from 'ai'
import type { WebContents } from 'electron'
import * as z from 'zod'

type EventSender = Pick<WebContents, 'isDestroyed' | 'send'>

const DEFAULT_TURN_COALESCE_WINDOW_MS = 16
const DEFAULT_TURN_COALESCE_MAX_CHARS = 2_048
const DEFAULT_SUBAGENT_COALESCE_WINDOW_MS = 16
const DEFAULT_SUBAGENT_COALESCE_MAX_CHARS = 2_048
const CODE_MODE_CONSOLE_MAX_CHUNK_CHARS = 16 * 1024

type CoalesceableDeltaChunk =
  | Extract<UIMessageChunk, { type: 'text-delta' }>
  | Extract<UIMessageChunk, { type: 'reasoning-delta' }>

type ToolOutputDeltaChunk = {
  type: 'data-tool-output-delta'
  id?: string
  transient?: boolean
  data: ToolOutputDeltaData
}

type CoalesceableChunkTurnEvent = {
  type: 'chunk'
  requestId: string
  chunk: CoalesceableDeltaChunk
}

type CoalesceableToolOutputTurnEvent = {
  type: 'chunk'
  requestId: string
  chunk: ToolOutputDeltaChunk
}

type CodeModeConsoleEvent = Extract<CodeModeExecutionEvent, { type: 'console' }>

type CoalesceableConsoleTurnEvent = {
  type: 'code-mode'
  requestId: string
  event: CodeModeConsoleEvent
}

type CoalesceableTurnEvent =
  CoalesceableChunkTurnEvent | CoalesceableToolOutputTurnEvent | CoalesceableConsoleTurnEvent

type CoalescedTurnEventOptions = {
  sessionId?: string
  windowMs?: number
  maxChars?: number
}

type CoalescedTurnEventSender = {
  emit: (event: TurnStreamEvent) => void
  flush: () => void
  dispose: () => void
}

type CoalescedSubagentEventOptions = {
  windowMs?: number
  maxChars?: number
}

type CoalescedSubagentEventSender = {
  emit: (event: SubagentIpcEvent) => void
  flush: () => void
  dispose: () => void
}

type PendingTurnDelta =
  | {
      kind: 'chunk'
      sessionId: string | undefined
      requestId: string
      chunk: CoalesceableDeltaChunk
    }
  | {
      kind: 'tool-output-delta'
      sessionId: string | undefined
      requestId: string
      chunk: ToolOutputDeltaChunk
    }
  | {
      kind: 'code-mode-console'
      sessionId: string | undefined
      requestId: string
      event: CodeModeConsoleEvent
    }

/**
 * Validates and sends one main->renderer push event through its shared contract.
 * Ignores destroyed senders and drops malformed payloads rather than throwing into
 * native Electron event listeners.
 */
function sendIpcEvent<C extends EventChannel>(
  sender: EventSender,
  channel: C,
  payload: NoInfer<IpcEventPayload<C>>
): boolean {
  if (sender.isDestroyed()) return false
  const parsed = z.safeParse(eventSchema(channel), payload)
  if (!parsed.success) {
    console.error(`Refusing to send invalid IPC event payload for ${channel}.`, parsed.error)
    return false
  }
  sender.send(channel, parsed.data)
  return true
}

function isStringValue<T>(value: T): boolean {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isCoalesceableToolOutputDeltaChunk(chunk: UIMessageChunk): chunk is ToolOutputDeltaChunk {
  if (chunk.type !== 'data-tool-output-delta') return false
  const raw = chunk.data
  if (Object.prototype.toString.call(raw) !== '[object Object]') return false
  // SAFETY: Object.prototype.toString confirmed a non-null plain object; each field is validated below.
  const candidate = raw as Partial<ToolOutputDeltaData>
  return (
    isStringValue(candidate.toolCallId) &&
    isStringValue(candidate.toolName) &&
    isStringValue(candidate.delta) &&
    (candidate.stream === 'stdout' ||
      candidate.stream === 'stderr' ||
      candidate.stream === 'preview') &&
    candidate.nestedCall === undefined
  )
}

function isCoalesceableTurnEvent(event: TurnStreamEvent): event is CoalesceableTurnEvent {
  if (event.type === 'chunk') {
    const { chunk } = event
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      return chunk.providerMetadata === undefined
    }
    return isCoalesceableToolOutputDeltaChunk(chunk)
  }
  return event.type === 'code-mode' && event.event.type === 'console'
}

function matchesPendingDelta(
  pending: PendingTurnDelta,
  sessionId: string | undefined,
  event: CoalesceableTurnEvent
): boolean {
  if (pending.sessionId !== sessionId || pending.requestId !== event.requestId) return false
  if (pending.kind === 'chunk' && event.type === 'chunk') {
    if (event.chunk.type !== 'text-delta' && event.chunk.type !== 'reasoning-delta') return false
    return pending.chunk.type === event.chunk.type && pending.chunk.id === event.chunk.id
  }
  if (pending.kind === 'tool-output-delta' && event.type === 'chunk') {
    if (!isCoalesceableToolOutputDeltaChunk(event.chunk)) return false
    return (
      pending.chunk.id === event.chunk.id &&
      pending.chunk.transient === event.chunk.transient &&
      pending.chunk.data.toolCallId === event.chunk.data.toolCallId &&
      pending.chunk.data.toolName === event.chunk.data.toolName &&
      pending.chunk.data.stream === event.chunk.data.stream &&
      pending.chunk.data.parentToolCallId === event.chunk.data.parentToolCallId
    )
  }
  if (pending.kind === 'code-mode-console' && event.type === 'code-mode') {
    return (
      pending.event.toolCallId === event.event.toolCallId &&
      pending.event.epoch === event.event.epoch &&
      pending.event.stream === event.event.stream &&
      pending.event.chunk.length + event.event.chunk.length <= CODE_MODE_CONSOLE_MAX_CHUNK_CHARS
    )
  }
  return false
}

function pendingDeltaLength(pending: PendingTurnDelta): number {
  if (pending.kind === 'chunk') return pending.chunk.delta.length
  if (pending.kind === 'tool-output-delta') return pending.chunk.data.delta.length
  return pending.event.chunk.length
}

/**
 * Coalesces consecutive high-frequency text/reasoning delta chunks for the
 * same `(sessionId, requestId, chunk.type, chunk.id)`, consecutive
 * `data-tool-output-delta` chunks for the same `(sessionId, requestId,
 * toolCallId, stream)`, and consecutive `code-mode` console chunks for the same
 * `(sessionId, requestId, toolCallId, epoch, stream)` within a 16ms window or
 * 2,048-character cap. Any non-matching, structural, tool, approval, status,
 * context-measurement, steering, subagent, or terminal event flushes buffered
 * text first so stream ordering stays exact.
 */
function createCoalescedTurnEventSender(
  sender: EventSender,
  sendFn: (event: TurnStreamEvent) => void = (event) => {
    sendIpcEvent(sender, IpcChannel.Chat_TurnEvent, event)
  },
  options: CoalescedTurnEventOptions = {}
): CoalescedTurnEventSender {
  const sessionId = options.sessionId
  const windowMs = options.windowMs ?? DEFAULT_TURN_COALESCE_WINDOW_MS
  const maxChars = options.maxChars ?? DEFAULT_TURN_COALESCE_MAX_CHARS

  let pending: PendingTurnDelta | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const clearPending = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    pending = undefined
  }

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!pending) return
    const next = pending
    pending = undefined
    if (disposed || sender.isDestroyed()) return
    if (next.kind === 'chunk' || next.kind === 'tool-output-delta') {
      sendFn({
        type: 'chunk',
        requestId: next.requestId,
        chunk: next.chunk
      })
      return
    }
    sendFn({
      type: 'code-mode',
      requestId: next.requestId,
      event: next.event
    })
  }

  const dispose = (): void => {
    disposed = true
    clearPending()
  }

  const emit = (event: TurnStreamEvent): void => {
    if (disposed || sender.isDestroyed()) {
      clearPending()
      return
    }

    if (!isCoalesceableTurnEvent(event)) {
      flush()
      if (disposed || sender.isDestroyed()) return
      sendFn(event)
      return
    }

    if (pending && !matchesPendingDelta(pending, sessionId, event)) {
      flush()
      if (disposed || sender.isDestroyed()) return
    }

    if (pending) {
      if (
        pending.kind === 'chunk' &&
        event.type === 'chunk' &&
        (event.chunk.type === 'text-delta' || event.chunk.type === 'reasoning-delta')
      ) {
        pending = {
          ...pending,
          chunk: {
            ...pending.chunk,
            delta: pending.chunk.delta + event.chunk.delta
          }
        }
      } else if (
        pending.kind === 'tool-output-delta' &&
        event.type === 'chunk' &&
        isCoalesceableToolOutputDeltaChunk(event.chunk)
      ) {
        pending = {
          ...pending,
          chunk: {
            ...pending.chunk,
            data: {
              ...pending.chunk.data,
              delta: pending.chunk.data.delta + event.chunk.data.delta
            }
          }
        }
      } else if (pending.kind === 'code-mode-console' && event.type === 'code-mode') {
        pending = {
          ...pending,
          event: {
            ...pending.event,
            chunk: pending.event.chunk + event.event.chunk,
            timestamp: event.event.timestamp
          }
        }
      }
    } else if (event.type === 'chunk') {
      if (isCoalesceableToolOutputDeltaChunk(event.chunk)) {
        pending = {
          kind: 'tool-output-delta',
          sessionId,
          requestId: event.requestId,
          chunk: { ...event.chunk, data: { ...event.chunk.data } }
        }
      } else {
        pending = {
          kind: 'chunk',
          sessionId,
          requestId: event.requestId,
          chunk: { ...event.chunk }
        }
      }
    } else {
      pending = {
        kind: 'code-mode-console',
        sessionId,
        requestId: event.requestId,
        event: { ...event.event }
      }
    }

    if (pendingDeltaLength(pending) >= maxChars || windowMs <= 0) {
      flush()
      return
    }

    if (timer === undefined) {
      timer = setTimeout(flush, windowMs)
    }
  }

  return { emit, flush, dispose }
}

function subagentRunBucketKey(sessionId: string, subagentRunId: string): string {
  return `${sessionId}\0${subagentRunId}`
}

function matchesPendingSubagentDelta(
  pending: SubagentDeltaFrame,
  next: SubagentDeltaFrame
): boolean {
  return (
    pending.sessionId === next.sessionId &&
    pending.subagentRunId === next.subagentRunId &&
    pending.stream === next.stream &&
    pending.step === next.step &&
    pending.workerId === next.workerId &&
    pending.toolCallId === next.toolCallId
  )
}

/**
 * Coalesces `subagent.delta` frames in a per-`(sessionId, subagentRunId)` map
 * within a 16ms window or 2,048-character cap so concurrent subagents never
 * defeat each other's coalescing. Within the same run, changing `workerId`,
 * `toolCallId`, `stream`, or `step` flushes that run's buffered frame first,
 * and any `subagent.upsert`, `subagent.event`, or `subagent.removed` flushes
 * pending output strictly beforehand so renderer state ordering stays exact.
 */
function createCoalescedSubagentEventSender(
  sender: EventSender,
  sendFn: (event: SubagentIpcEvent) => void,
  options: CoalescedSubagentEventOptions = {}
): CoalescedSubagentEventSender {
  const windowMs = options.windowMs ?? DEFAULT_SUBAGENT_COALESCE_WINDOW_MS
  const maxChars = options.maxChars ?? DEFAULT_SUBAGENT_COALESCE_MAX_CHARS

  const pending = new Map<string, SubagentDeltaFrame>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const clearPending = (): void => {
    clearTimer()
    pending.clear()
  }

  const flushKey = (key: string): void => {
    const frame = pending.get(key)
    if (!frame) return
    pending.delete(key)
    if (pending.size === 0) clearTimer()
    if (disposed || sender.isDestroyed()) return
    sendFn(frame)
  }

  const flush = (): void => {
    clearTimer()
    if (pending.size === 0) return
    const frames = Array.from(pending.values())
    pending.clear()
    if (disposed || sender.isDestroyed()) return
    for (const frame of frames) {
      if (disposed || sender.isDestroyed()) return
      sendFn(frame)
    }
  }

  const dispose = (): void => {
    disposed = true
    clearPending()
  }

  const emit = (event: SubagentIpcEvent): void => {
    if (disposed || sender.isDestroyed()) {
      clearPending()
      return
    }

    if (event.type !== 'subagent.delta') {
      flush()
      if (disposed || sender.isDestroyed()) return
      sendFn(event)
      return
    }

    const key = subagentRunBucketKey(event.sessionId, event.subagentRunId)
    const existing = pending.get(key)
    if (existing && !matchesPendingSubagentDelta(existing, event)) {
      flushKey(key)
      if (disposed || sender.isDestroyed()) return
    }

    const current = pending.get(key)
    const nextFrame: SubagentDeltaFrame = current
      ? {
          ...current,
          delta: current.delta + event.delta,
          timestamp: event.timestamp
        }
      : { ...event }
    pending.set(key, nextFrame)

    if (nextFrame.delta.length >= maxChars || windowMs <= 0) {
      flushKey(key)
      return
    }

    if (timer === undefined) {
      timer = setTimeout(flush, windowMs)
    }
  }

  return { emit, flush, dispose }
}

export type {
  CoalescedSubagentEventOptions,
  CoalescedSubagentEventSender,
  CoalescedTurnEventOptions,
  CoalescedTurnEventSender,
  EventSender
}
export {
  CODE_MODE_CONSOLE_MAX_CHUNK_CHARS,
  createCoalescedSubagentEventSender,
  createCoalescedTurnEventSender,
  DEFAULT_SUBAGENT_COALESCE_MAX_CHARS,
  DEFAULT_SUBAGENT_COALESCE_WINDOW_MS,
  DEFAULT_TURN_COALESCE_MAX_CHARS,
  DEFAULT_TURN_COALESCE_WINDOW_MS,
  sendIpcEvent
}
