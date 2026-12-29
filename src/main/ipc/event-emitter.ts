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
  /** Optional post-coalesce delta transformer (e.g. `redactSecrets` on flush). */
  transformDelta?: (delta: string) => string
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

function getObjectTag<T>(value: T): string {
  return Object.prototype.toString.call(value)
}

function isStringValue<T>(value: T): boolean {
  return getObjectTag(value) === '[object String]'
}

function isNonEmptyString<T>(value: T): boolean {
  // SAFETY: guarded by isStringValue check immediately before length access.
  return isStringValue(value) && (value as string).length > 0
}

function isPlainObject<T>(value: T): boolean {
  return getObjectTag(value) === '[object Object]'
}

function isCoalesceableToolOutputDeltaChunk(chunk: UIMessageChunk): chunk is ToolOutputDeltaChunk {
  if (chunk.type !== 'data-tool-output-delta') return false
  const raw = chunk.data
  if (!isPlainObject(raw)) return false
  // SAFETY: isPlainObject confirmed a non-null plain object; each field is validated below.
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

function isValidProductionStreamingFrame<C extends EventChannel>(
  channel: C,
  payload: IpcEventPayload<C>
): boolean {
  if (!isPlainObject(payload)) return false
  if (channel === IpcChannel.Chat_TurnEvent) {
    // SAFETY: channel check and isPlainObject narrow payload to a TurnStreamEvent candidate object.
    const candidate = payload as Partial<TurnStreamEvent>
    if (!isNonEmptyString(candidate.requestId)) return false
    if (candidate.type === 'chunk') {
      const chunk = candidate.chunk
      if (!isPlainObject(chunk) || !chunk) return false
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
        return (
          isNonEmptyString(chunk.id) &&
          isStringValue(chunk.delta) &&
          chunk.providerMetadata === undefined
        )
      }
      if (isCoalesceableToolOutputDeltaChunk(chunk)) {
        return (
          isNonEmptyString(chunk.data.toolCallId) &&
          isNonEmptyString(chunk.data.toolName) &&
          (chunk.data.parentToolCallId === undefined ||
            isNonEmptyString(chunk.data.parentToolCallId))
        )
      }
      return false
    }
    if (candidate.type === 'code-mode') {
      const ev = candidate.event
      if (!isPlainObject(ev) || !ev || ev.type !== 'console') return false
      return (
        isNonEmptyString(ev.toolCallId) &&
        Number.isInteger(ev.epoch) &&
        ev.epoch >= 0 &&
        (ev.stream === 'stdout' || ev.stream === 'stderr') &&
        isStringValue(ev.chunk) &&
        ev.chunk.length <= CODE_MODE_CONSOLE_MAX_CHUNK_CHARS &&
        Number.isFinite(ev.timestamp)
      )
    }
    return false
  }
  if (channel === IpcChannel.Agents_Event) {
    // SAFETY: channel check and isPlainObject narrow payload to a SubagentDeltaFrame candidate object.
    const candidate = payload as Partial<SubagentDeltaFrame>
    if (candidate.type !== 'subagent.delta') return false
    return (
      isNonEmptyString(candidate.sessionId) &&
      isNonEmptyString(candidate.subagentRunId) &&
      (candidate.workerId === undefined || isNonEmptyString(candidate.workerId)) &&
      (candidate.toolCallId === undefined || isNonEmptyString(candidate.toolCallId)) &&
      (candidate.stream === 'text' ||
        candidate.stream === 'reasoning' ||
        candidate.stream === 'output' ||
        candidate.stream === 'stdout' ||
        candidate.stream === 'stderr' ||
        candidate.stream === 'preview') &&
      Number.isInteger(candidate.step) &&
      Number(candidate.step) >= 0 &&
      isStringValue(candidate.delta) &&
      Number.isFinite(candidate.timestamp)
    )
  }
  return false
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
  if (process.env.NODE_ENV === 'production' && isValidProductionStreamingFrame(channel, payload)) {
    sender.send(channel, payload)
    return true
  }
  const parsed = z.safeParse(eventSchema(channel), payload)
  if (!parsed.success) {
    console.error(`Refusing to send invalid IPC event payload for ${channel}.`, parsed.error)
    return false
  }
  sender.send(channel, parsed.data)
  return true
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

function turnDeltaBucketKey(event: CoalesceableTurnEvent): string {
  if (event.type === 'code-mode') {
    return 'code-mode-console'
  }
  if (isCoalesceableToolOutputDeltaChunk(event.chunk)) {
    return `tool-output:${event.requestId}\0${event.chunk.data.toolCallId}`
  }
  return 'chunk'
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
 * Coalesces high-frequency turn deltas across independent keyed stream buckets:
 * - `'chunk'` for text/reasoning deltas (`chunk.type` + `chunk.id`),
 * - `'tool-output:<requestId>\0<toolCallId>'` so concurrent parallel tools
 *   coalesce independently without flushing each other while preserving
 *   stdout/stderr stream ordering within each `toolCallId`,
 * - `'code-mode-console'` for QuickJS console chunks (`toolCallId` + `epoch` + `stream`).
 *
 * Any structural, tool-lifecycle, approval, status, context-measurement,
 * steering, or terminal event flushes all buffered buckets in insertion order
 * before emitting so stream ordering stays exact.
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

  const pending = new Map<string, PendingTurnDelta>()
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

  const emitPendingItem = (item: PendingTurnDelta): void => {
    if (disposed || sender.isDestroyed()) return
    if (item.kind === 'chunk' || item.kind === 'tool-output-delta') {
      sendFn({
        type: 'chunk',
        requestId: item.requestId,
        chunk: item.chunk
      })
      return
    }
    sendFn({
      type: 'code-mode',
      requestId: item.requestId,
      event: item.event
    })
  }

  const flushKey = (key: string): void => {
    const item = pending.get(key)
    if (!item) return
    pending.delete(key)
    if (pending.size === 0) clearTimer()
    emitPendingItem(item)
  }

  const flush = (): void => {
    clearTimer()
    if (pending.size === 0) return
    const items = Array.from(pending.values())
    pending.clear()
    if (disposed || sender.isDestroyed()) return
    for (const item of items) {
      if (disposed || sender.isDestroyed()) return
      emitPendingItem(item)
    }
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

    const bucketKey = turnDeltaBucketKey(event)
    const existing = pending.get(bucketKey)
    if (existing && !matchesPendingDelta(existing, sessionId, event)) {
      flushKey(bucketKey)
      if (disposed || sender.isDestroyed()) return
    }

    const current = pending.get(bucketKey)
    let nextPending: PendingTurnDelta
    if (current) {
      if (
        current.kind === 'chunk' &&
        event.type === 'chunk' &&
        (event.chunk.type === 'text-delta' || event.chunk.type === 'reasoning-delta')
      ) {
        nextPending = {
          ...current,
          chunk: {
            ...current.chunk,
            delta: current.chunk.delta + event.chunk.delta
          }
        }
      } else if (
        current.kind === 'tool-output-delta' &&
        event.type === 'chunk' &&
        isCoalesceableToolOutputDeltaChunk(event.chunk)
      ) {
        nextPending = {
          ...current,
          chunk: {
            ...current.chunk,
            data: {
              ...current.chunk.data,
              delta: current.chunk.data.delta + event.chunk.data.delta
            }
          }
        }
      } else if (current.kind === 'code-mode-console' && event.type === 'code-mode') {
        nextPending = {
          ...current,
          event: {
            ...current.event,
            chunk: current.event.chunk + event.event.chunk,
            timestamp: event.event.timestamp
          }
        }
      } else {
        return
      }
    } else if (event.type === 'chunk') {
      if (isCoalesceableToolOutputDeltaChunk(event.chunk)) {
        nextPending = {
          kind: 'tool-output-delta',
          sessionId,
          requestId: event.requestId,
          chunk: { ...event.chunk, data: { ...event.chunk.data } }
        }
      } else {
        nextPending = {
          kind: 'chunk',
          sessionId,
          requestId: event.requestId,
          chunk: { ...event.chunk }
        }
      }
    } else {
      nextPending = {
        kind: 'code-mode-console',
        sessionId,
        requestId: event.requestId,
        event: { ...event.event }
      }
    }

    pending.set(bucketKey, nextPending)

    if (pendingDeltaLength(nextPending) >= maxChars || windowMs <= 0) {
      flushKey(bucketKey)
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

function resolveMilestoneTargetRunId(
  event: Exclude<SubagentIpcEvent, SubagentDeltaFrame>
): string | undefined {
  if (event.type === 'subagent.upsert') return event.run.runId
  if (event.type === 'subagent.event') return event.event.runId
  return event.subagentRunId
}

/**
 * Coalesces `subagent.delta` frames in a per-`(sessionId, subagentRunId)` map
 * within a 16ms window or 2,048-character cap so concurrent subagents never
 * defeat each other's coalescing. Within the same run, changing `workerId`,
 * `toolCallId`, `stream`, or `step` flushes that run's buffered frame first,
 * and `subagent.upsert` / `subagent.event` / `subagent.removed` flush ONLY the
 * affected run's buffered output strictly beforehand without interrupting
 * sibling workers' coalescing windows.
 */
function createCoalescedSubagentEventSender(
  sender: EventSender,
  sendFn: (event: SubagentIpcEvent) => void,
  options: CoalescedSubagentEventOptions = {}
): CoalescedSubagentEventSender {
  const windowMs = options.windowMs ?? DEFAULT_SUBAGENT_COALESCE_WINDOW_MS
  const maxChars = options.maxChars ?? DEFAULT_SUBAGENT_COALESCE_MAX_CHARS
  const transformDelta = options.transformDelta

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

  const deliverFrame = (frame: SubagentDeltaFrame): void => {
    if (disposed || sender.isDestroyed()) return
    if (transformDelta && frame.delta.length > 0) {
      const transformed = transformDelta(frame.delta)
      sendFn(transformed === frame.delta ? frame : { ...frame, delta: transformed })
      return
    }
    sendFn(frame)
  }

  const flushKey = (key: string): void => {
    const frame = pending.get(key)
    if (!frame) return
    pending.delete(key)
    if (pending.size === 0) clearTimer()
    deliverFrame(frame)
  }

  const flushSession = (sessionId: string): void => {
    const prefix = `${sessionId}\0`
    for (const key of Array.from(pending.keys())) {
      if (key.startsWith(prefix)) {
        flushKey(key)
      }
    }
  }

  const flush = (): void => {
    clearTimer()
    if (pending.size === 0) return
    const frames = Array.from(pending.values())
    pending.clear()
    if (disposed || sender.isDestroyed()) return
    for (const frame of frames) {
      if (disposed || sender.isDestroyed()) return
      deliverFrame(frame)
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
      const targetRunId = resolveMilestoneTargetRunId(event)
      if (targetRunId !== undefined) {
        flushKey(subagentRunBucketKey(event.sessionId, targetRunId))
      } else {
        flushSession(event.sessionId)
      }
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
