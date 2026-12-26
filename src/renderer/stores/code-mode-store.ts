import type {
  CodeModeEpochPhase,
  CodeModeExecutionEvent,
  CodeModeInnerCallRecord,
  CodeModeMetrics
} from '@mico/protocol'
import * as React from 'react'

const MAX_CODE_MODE_RUNS = 64
const MAX_INNER_CALLS_PER_RUN = 256
const MAX_CONSOLE_LINES_PER_RUN = 200

type CodeModeConsoleLine = {
  readonly stream: 'stdout' | 'stderr'
  readonly text: string
  readonly epoch: number
  readonly timestamp: number
}

type CodeModeApprovalPause = {
  readonly epoch: number
  readonly seq: number
  readonly approvalId: string
  readonly toolName: string
  readonly reason?: string
  readonly timestamp: number
}

type CodeModeRunState = {
  readonly toolCallId: string
  readonly status: CodeModeEpochPhase
  readonly epochs: number
  readonly innerCalls: readonly CodeModeInnerCallRecord[]
  readonly consoleLines: readonly CodeModeConsoleLine[]
  readonly metrics?: CodeModeMetrics
  readonly error?: string
  readonly pausedApproval?: CodeModeApprovalPause
  readonly updatedAt: number
}

const runsByToolCallId = new Map<string, CodeModeRunState>()
const listenersByToolCallId = new Map<string, Set<() => void>>()

function emitToolCall(toolCallId: string): void {
  const listeners = listenersByToolCallId.get(toolCallId)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function setRunLru(toolCallId: string, next: CodeModeRunState): string | undefined {
  runsByToolCallId.delete(toolCallId)
  runsByToolCallId.set(toolCallId, next)

  let evictedId: string | undefined
  if (runsByToolCallId.size > MAX_CODE_MODE_RUNS) {
    const oldestKey = runsByToolCallId.keys().next().value
    if (oldestKey !== undefined && oldestKey !== toolCallId) {
      runsByToolCallId.delete(oldestKey)
      evictedId = oldestKey
    }
  }
  return evictedId
}

function createEmptyRunState(toolCallId: string, timestamp: number): CodeModeRunState {
  return {
    toolCallId,
    status: 'running',
    epochs: 1,
    innerCalls: [],
    consoleLines: [],
    updatedAt: timestamp
  }
}

function upsertInnerCall(
  calls: readonly CodeModeInnerCallRecord[],
  incoming: CodeModeInnerCallRecord
): readonly CodeModeInnerCallRecord[] {
  const index = calls.findIndex((item) => item.seq === incoming.seq)
  if (index >= 0) {
    const previous = calls[index]
    const replay = incoming.replayed || incoming.status === 'replayed'
    // Reusing a result cannot change its original execution time or erase a rejection.
    const preserveOutcome =
      replay &&
      (previous.status === 'failed' ||
        previous.status === 'blocked' ||
        previous.status === 'denied')
    const merged: CodeModeInnerCallRecord = {
      ...previous,
      ...incoming,
      status: preserveOutcome ? previous.status : incoming.status,
      startedAt: replay ? previous.startedAt : incoming.startedAt,
      durationMs: replay ? (previous.durationMs ?? incoming.durationMs) : incoming.durationMs,
      summary: incoming.summary ?? previous.summary
    }
    const next = calls.slice()
    next[index] = merged
    return next
  }

  const next = [...calls, incoming]
  next.sort((left, right) => left.seq - right.seq)
  if (next.length > MAX_INNER_CALLS_PER_RUN) {
    return next.slice(next.length - MAX_INNER_CALLS_PER_RUN)
  }
  return next
}

function appendConsoleLine(
  lines: readonly CodeModeConsoleLine[],
  entry: CodeModeConsoleLine
): readonly CodeModeConsoleLine[] {
  if (!entry.text) return lines
  const next = [...lines, entry]
  if (next.length > MAX_CONSOLE_LINES_PER_RUN) {
    return next.slice(next.length - MAX_CONSOLE_LINES_PER_RUN)
  }
  return next
}

function reduceCodeModeEvent(
  previous: CodeModeRunState | undefined,
  event: CodeModeExecutionEvent
): CodeModeRunState {
  const base = previous ?? createEmptyRunState(event.toolCallId, event.timestamp)
  const nextEpochs = Math.max(base.epochs, event.epoch)

  switch (event.type) {
    case 'epoch_start':
      return {
        ...base,
        status: event.phase,
        epochs: nextEpochs,
        pausedApproval: undefined,
        updatedAt: event.timestamp
      }

    case 'inner_call': {
      const innerCalls = upsertInnerCall(base.innerCalls, event.call)
      const clearPause =
        base.pausedApproval?.seq === event.call.seq && event.call.status !== 'paused_approval'
      return {
        ...base,
        status:
          base.status === 'idle' || (clearPause && base.status === 'paused_approval')
            ? 'running'
            : base.status,
        epochs: nextEpochs,
        innerCalls,
        pausedApproval: clearPause ? undefined : base.pausedApproval,
        updatedAt: event.timestamp
      }
    }

    case 'console':
      return {
        ...base,
        epochs: nextEpochs,
        consoleLines: appendConsoleLine(base.consoleLines, {
          stream: event.stream,
          text: event.chunk,
          epoch: event.epoch,
          timestamp: event.timestamp
        }),
        updatedAt: event.timestamp
      }

    case 'approval_paused': {
      const existing = base.innerCalls.find((item) => item.seq === event.seq)
      const pausedRecord: CodeModeInnerCallRecord = existing
        ? {
            ...existing,
            status: 'paused_approval',
            approvalId: event.approvalId
          }
        : {
            seq: event.seq,
            toolCallId: `approval-${event.approvalId}`,
            namespace: 'tools',
            method: event.toolName,
            toolName: event.toolName,
            status: 'paused_approval',
            startedAt: event.timestamp,
            approvalId: event.approvalId
          }
      return {
        ...base,
        status: 'paused_approval',
        epochs: nextEpochs,
        innerCalls: upsertInnerCall(base.innerCalls, pausedRecord),
        pausedApproval: {
          epoch: event.epoch,
          seq: event.seq,
          approvalId: event.approvalId,
          toolName: event.toolName,
          reason: event.reason,
          timestamp: event.timestamp
        },
        updatedAt: event.timestamp
      }
    }

    case 'completed':
      return {
        ...base,
        status: event.phase,
        innerCalls: base.innerCalls.map((call) => {
          if (call.status !== 'paused_approval') return call
          return {
            ...call,
            status: event.phase === 'denied' ? 'denied' : 'failed',
            finishedAt: event.timestamp
          }
        }),
        epochs: Math.max(nextEpochs, event.metrics.epochsRun),
        metrics: event.metrics,
        error: event.error,
        pausedApproval: undefined,
        updatedAt: event.timestamp
      }
  }
}

/** Applies a live `CodeModeExecutionEvent` into the bounded per-`toolCallId` LRU store. */
function applyCodeModeEvent(event: CodeModeExecutionEvent): void {
  const previous = runsByToolCallId.get(event.toolCallId)
  const next = reduceCodeModeEvent(previous, event)
  const evictedId = setRunLru(event.toolCallId, next)
  emitToolCall(event.toolCallId)
  if (evictedId) {
    emitToolCall(evictedId)
  }
}

function getCodeModeRun(toolCallId: string | null | undefined): CodeModeRunState | undefined {
  if (!toolCallId) return undefined
  return runsByToolCallId.get(toolCallId)
}

function subscribeCodeModeRun(
  toolCallId: string | null | undefined,
  listener: () => void
): () => void {
  if (!toolCallId) return () => undefined
  let listeners = listenersByToolCallId.get(toolCallId)
  if (!listeners) {
    listeners = new Set()
    listenersByToolCallId.set(toolCallId, listeners)
  }
  listeners.add(listener)

  let active = true
  return () => {
    if (!active) return
    active = false
    const current = listenersByToolCallId.get(toolCallId)
    if (current) {
      current.delete(listener)
      if (current.size === 0) {
        listenersByToolCallId.delete(toolCallId)
      }
    }
  }
}

function useCodeModeRun(toolCallId: string | null | undefined): CodeModeRunState | undefined {
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeCodeModeRun(toolCallId, listener),
    [toolCallId]
  )
  const getSnapshot = React.useCallback(() => getCodeModeRun(toolCallId), [toolCallId])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Test-only seam to clear live Code Mode state across Vitest cases without `vi.mock`. */
function resetCodeModeStoreForTests(): void {
  const affectedIds = new Set<string>([...runsByToolCallId.keys(), ...listenersByToolCallId.keys()])
  runsByToolCallId.clear()
  for (const toolCallId of affectedIds) {
    emitToolCall(toolCallId)
  }
}

export {
  applyCodeModeEvent,
  type CodeModeApprovalPause,
  type CodeModeConsoleLine,
  type CodeModeRunState,
  getCodeModeRun,
  MAX_CODE_MODE_RUNS,
  resetCodeModeStoreForTests,
  subscribeCodeModeRun,
  useCodeModeRun
}
