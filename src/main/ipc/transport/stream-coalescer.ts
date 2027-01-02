import {
  type CodeModeExecutionEvent,
  decodeToolOutputDeltaData,
  MAX_TOOL_OUTPUT_DELTA_CHARS,
  type ToolOutputDeltaData,
  type TurnStreamChunk,
  type TurnStreamEvent
} from '@mico/protocol'
import type { SubagentDeltaFrame, SubagentIpcEvent } from '@shared/ipc/schemas/agents'

import { CODE_MODE_CONSOLE_MAX_CHUNK_CHARS, type EventSender } from './event-emitter'

const DEFAULT_TURN_COALESCE_WINDOW_MS = 16
const DEFAULT_TURN_COALESCE_MAX_CHARS = 2_048
const DEFAULT_SUBAGENT_COALESCE_WINDOW_MS = 16
const DEFAULT_SUBAGENT_COALESCE_MAX_CHARS = 2_048

type CoalescedEventSender<TEvent> = {
  emit: (event: TEvent) => void
  flush: () => void
  dispose: () => void
}

type KeyedCoalescerPolicy<TEvent, TCoalesceable extends TEvent, TBucket> = {
  windowMs: number
  maxChars: number
  isCoalesceable: (event: TEvent) => event is TCoalesceable
  bucketKey: (event: TCoalesceable) => string
  /** Optional single-bucket flush key for non-coalesceable events; omit to flush all buckets. */
  flushKeyForNonCoalesceable?: (event: Exclude<TEvent, TCoalesceable>) => string
  createBucket: (event: TCoalesceable) => TBucket
  mergeBucket: (existing: TBucket, event: TCoalesceable) => TBucket | undefined
  bucketLength: (bucket: TBucket) => number
  toEvent: (bucket: TBucket) => TEvent
}

function createKeyedCoalescer<TEvent, TCoalesceable extends TEvent, TBucket>(
  sender: EventSender,
  sendFn: (event: TEvent) => void,
  policy: KeyedCoalescerPolicy<TEvent, TCoalesceable, TBucket>
): CoalescedEventSender<TEvent> {
  const pending = new Map<string, TBucket>()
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

  const deliverBucket = (bucket: TBucket): void => {
    if (disposed || sender.isDestroyed()) return
    sendFn(policy.toEvent(bucket))
  }

  const flushKey = (key: string): void => {
    const bucket = pending.get(key)
    if (bucket === undefined) return
    pending.delete(key)
    if (pending.size === 0) clearTimer()
    deliverBucket(bucket)
  }

  const flush = (): void => {
    clearTimer()
    if (pending.size === 0) return
    const buckets = Array.from(pending.values())
    pending.clear()
    if (disposed || sender.isDestroyed()) return
    for (const bucket of buckets) {
      if (disposed || sender.isDestroyed()) return
      deliverBucket(bucket)
    }
  }

  const dispose = (): void => {
    disposed = true
    clearPending()
  }

  const emit = (event: TEvent): void => {
    if (disposed || sender.isDestroyed()) {
      clearPending()
      return
    }

    if (!policy.isCoalesceable(event)) {
      if (policy.flushKeyForNonCoalesceable) {
        // SAFETY: guarded by !policy.isCoalesceable(event) immediately above.
        flushKey(policy.flushKeyForNonCoalesceable(event as Exclude<TEvent, TCoalesceable>))
      } else {
        flush()
      }
      if (disposed || sender.isDestroyed()) return
      sendFn(event)
      return
    }

    const key = policy.bucketKey(event)
    const existing = pending.get(key)
    let nextBucket: TBucket
    if (existing !== undefined) {
      const merged = policy.mergeBucket(existing, event)
      if (merged !== undefined) {
        nextBucket = merged
      } else {
        flushKey(key)
        if (disposed || sender.isDestroyed()) return
        nextBucket = policy.createBucket(event)
      }
    } else {
      nextBucket = policy.createBucket(event)
    }

    pending.set(key, nextBucket)

    if (policy.bucketLength(nextBucket) >= policy.maxChars || policy.windowMs <= 0) {
      flushKey(key)
      return
    }

    if (timer === undefined) {
      timer = setTimeout(flush, policy.windowMs)
    }
  }

  return { emit, flush, dispose }
}

type CoalesceableDeltaChunk =
  | Extract<TurnStreamChunk, { type: 'text-delta' }>
  | Extract<TurnStreamChunk, { type: 'reasoning-delta' }>

type ToolOutputDeltaChunk = {
  type: 'data-tool-output-delta'
  id?: string
  transient?: boolean
  data: ToolOutputDeltaData
}

type CodeModeConsoleEvent = Extract<CodeModeExecutionEvent, { type: 'console' }>

type CoalesceableTurnEvent =
  | {
      type: 'chunk'
      requestId: string
      chunk: CoalesceableDeltaChunk
    }
  | {
      type: 'chunk'
      requestId: string
      chunk: ToolOutputDeltaChunk
    }
  | {
      type: 'code-mode'
      requestId: string
      event: CodeModeConsoleEvent
    }

type PendingTurnDelta =
  | {
      kind: 'chunk'
      requestId: string
      chunk: CoalesceableDeltaChunk
    }
  | {
      kind: 'tool-output-delta'
      requestId: string
      chunk: ToolOutputDeltaChunk
    }
  | {
      kind: 'code-mode-console'
      requestId: string
      event: CodeModeConsoleEvent
    }

function isCoalesceableTurnEvent(event: TurnStreamEvent): event is CoalesceableTurnEvent {
  if (event.type === 'chunk') {
    const { chunk } = event
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      return chunk.providerMetadata === undefined
    }
    if (chunk.type !== 'data-tool-output-delta') return false
    const output = decodeToolOutputDeltaData(chunk.data)
    return output !== undefined && !output.nestedCall
  }
  return event.type === 'code-mode' && event.event.type === 'console'
}

function turnDeltaBucketKey(event: CoalesceableTurnEvent): string {
  if (event.type === 'code-mode') {
    return 'code-mode-console'
  }
  if (event.chunk.type === 'data-tool-output-delta') {
    return `tool-output:${event.requestId}\0${event.chunk.data.toolCallId}`
  }
  return 'chunk'
}

function createPendingTurnDelta(event: CoalesceableTurnEvent): PendingTurnDelta {
  if (event.type === 'code-mode') {
    return {
      kind: 'code-mode-console',
      requestId: event.requestId,
      event: { ...event.event }
    }
  }
  if (event.chunk.type === 'data-tool-output-delta') {
    return {
      kind: 'tool-output-delta',
      requestId: event.requestId,
      chunk: { ...event.chunk, data: { ...event.chunk.data } }
    }
  }
  return {
    kind: 'chunk',
    requestId: event.requestId,
    chunk: { ...event.chunk }
  }
}

function mergePendingTurnDelta(
  pending: PendingTurnDelta,
  event: CoalesceableTurnEvent
): PendingTurnDelta | undefined {
  if (pending.requestId !== event.requestId) return undefined
  if (pending.kind === 'chunk' && event.type === 'chunk') {
    if (event.chunk.type !== 'text-delta' && event.chunk.type !== 'reasoning-delta') {
      return undefined
    }
    if (pending.chunk.type !== event.chunk.type || pending.chunk.id !== event.chunk.id) {
      return undefined
    }
    return {
      ...pending,
      chunk: {
        ...pending.chunk,
        delta: pending.chunk.delta + event.chunk.delta
      }
    }
  }
  if (pending.kind === 'tool-output-delta' && event.type === 'chunk') {
    if (event.chunk.type !== 'data-tool-output-delta') return undefined
    if (
      pending.chunk.id !== event.chunk.id ||
      pending.chunk.transient !== event.chunk.transient ||
      pending.chunk.data.toolCallId !== event.chunk.data.toolCallId ||
      pending.chunk.data.toolName !== event.chunk.data.toolName ||
      pending.chunk.data.stream !== event.chunk.data.stream ||
      pending.chunk.data.parentToolCallId !== event.chunk.data.parentToolCallId ||
      pending.chunk.data.delta.length + event.chunk.data.delta.length > MAX_TOOL_OUTPUT_DELTA_CHARS
    ) {
      return undefined
    }
    return {
      ...pending,
      chunk: {
        ...pending.chunk,
        data: {
          ...pending.chunk.data,
          delta: pending.chunk.data.delta + event.chunk.data.delta
        }
      }
    }
  }
  if (pending.kind === 'code-mode-console' && event.type === 'code-mode') {
    if (
      pending.event.toolCallId !== event.event.toolCallId ||
      pending.event.epoch !== event.event.epoch ||
      pending.event.stream !== event.event.stream ||
      pending.event.chunk.length + event.event.chunk.length > CODE_MODE_CONSOLE_MAX_CHUNK_CHARS
    ) {
      return undefined
    }
    return {
      ...pending,
      event: {
        ...pending.event,
        chunk: pending.event.chunk + event.event.chunk,
        timestamp: event.event.timestamp
      }
    }
  }
  return undefined
}

function pendingTurnDeltaLength(pending: PendingTurnDelta): number {
  if (pending.kind === 'chunk') return pending.chunk.delta.length
  if (pending.kind === 'tool-output-delta') return pending.chunk.data.delta.length
  return pending.event.chunk.length
}

function pendingTurnDeltaToEvent(pending: PendingTurnDelta): TurnStreamEvent {
  if (pending.kind === 'code-mode-console') {
    return {
      type: 'code-mode',
      requestId: pending.requestId,
      event: pending.event
    }
  }
  return {
    type: 'chunk',
    requestId: pending.requestId,
    chunk: pending.chunk
  }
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
  sendFn: (event: TurnStreamEvent) => void,
  options: { windowMs?: number; maxChars?: number } = {}
): CoalescedEventSender<TurnStreamEvent> {
  return createKeyedCoalescer(sender, sendFn, {
    windowMs: options.windowMs ?? DEFAULT_TURN_COALESCE_WINDOW_MS,
    maxChars: options.maxChars ?? DEFAULT_TURN_COALESCE_MAX_CHARS,
    isCoalesceable: isCoalesceableTurnEvent,
    bucketKey: turnDeltaBucketKey,
    createBucket: createPendingTurnDelta,
    mergeBucket: mergePendingTurnDelta,
    bucketLength: pendingTurnDeltaLength,
    toEvent: pendingTurnDeltaToEvent
  })
}

function isSubagentDeltaFrame(event: SubagentIpcEvent): event is SubagentDeltaFrame {
  return event.type === 'subagent.delta'
}

function subagentRunBucketKey(sessionId: string, subagentRunId: string): string {
  return `${sessionId}\0${subagentRunId}`
}

function resolveMilestoneTargetRunId(event: Exclude<SubagentIpcEvent, SubagentDeltaFrame>): string {
  if (event.type === 'subagent.upsert') return event.run.runId
  if (event.type === 'subagent.event') return event.event.runId
  return event.subagentRunId
}

function mergePendingSubagentDelta(
  pending: SubagentDeltaFrame,
  next: SubagentDeltaFrame
): SubagentDeltaFrame | undefined {
  if (
    pending.sessionId !== next.sessionId ||
    pending.subagentRunId !== next.subagentRunId ||
    pending.stream !== next.stream ||
    pending.step !== next.step ||
    pending.toolCallId !== next.toolCallId
  ) {
    return undefined
  }
  return {
    ...pending,
    delta: pending.delta + next.delta,
    timestamp: next.timestamp
  }
}

/**
 * Coalesce deltas by session and run. A milestone or a change of tool, stream
 * or step flushes only the affected run before the next frame.
 */
function createCoalescedSubagentEventSender(
  sender: EventSender,
  sendFn: (event: SubagentIpcEvent) => void,
  options: {
    windowMs?: number
    maxChars?: number
    /** Optional post-coalesce delta transformer (e.g. `redactSecrets` on flush). */
    transformDelta?: (delta: string) => string
  } = {}
): CoalescedEventSender<SubagentIpcEvent> {
  const transformDelta = options.transformDelta
  return createKeyedCoalescer(sender, sendFn, {
    windowMs: options.windowMs ?? DEFAULT_SUBAGENT_COALESCE_WINDOW_MS,
    maxChars: options.maxChars ?? DEFAULT_SUBAGENT_COALESCE_MAX_CHARS,
    isCoalesceable: isSubagentDeltaFrame,
    bucketKey: (frame) => subagentRunBucketKey(frame.sessionId, frame.subagentRunId),
    flushKeyForNonCoalesceable: (event) =>
      subagentRunBucketKey(event.sessionId, resolveMilestoneTargetRunId(event)),
    createBucket: (frame) => ({ ...frame }),
    mergeBucket: mergePendingSubagentDelta,
    bucketLength: (frame) => frame.delta.length,
    toEvent: (frame) => {
      if (transformDelta && frame.delta.length > 0) {
        const transformed = transformDelta(frame.delta)
        return transformed === frame.delta ? frame : { ...frame, delta: transformed }
      }
      return frame
    }
  })
}

export {
  createCoalescedSubagentEventSender,
  createCoalescedTurnEventSender,
  DEFAULT_SUBAGENT_COALESCE_MAX_CHARS,
  DEFAULT_SUBAGENT_COALESCE_WINDOW_MS,
  DEFAULT_TURN_COALESCE_MAX_CHARS,
  DEFAULT_TURN_COALESCE_WINDOW_MS
}
