import type { ToolOutputDeltaData, ToolOutputNestedCall } from '@mico/protocol'
import { createFrameBatcher } from '@renderer/lib'
import * as React from 'react'

const MAX_TRACKED_TOOL_OUTPUTS = 64
const MAX_TOOL_OUTPUT_STREAM_CHARS = 256 * 1024
const MAX_TOOL_OUTPUT_CHUNKS = 512
const TOOL_OUTPUT_SLAB_CHARS = 4 * 1024

type ToolOutputStreamKind = ToolOutputDeltaData['stream']

type ToolLiveOutputChunk = {
  readonly stream: 'stdout' | 'stderr'
  readonly text: string
}

type ToolLiveOutput = {
  readonly chunks?: readonly ToolLiveOutputChunk[]
  readonly preview: string
  readonly stderr: string
  readonly stdout: string
  readonly lastStream?: ToolOutputStreamKind
  readonly nestedCall?: ToolOutputNestedCall
  readonly truncated: boolean
}

type DirtyToolOutputSegment = {
  stream: ToolOutputStreamKind
  text: string
  nestedCall?: ToolOutputNestedCall
}

const outputByToolCallId = new Map<string, ToolLiveOutput>()
const dirtySegmentsByToolCallId = new Map<string, DirtyToolOutputSegment[]>()
const listenersByToolCallId = new Map<string, Set<() => void>>()
const pendingNotifyIds = new Set<string>()

function emitToolOutput(toolCallId: string): void {
  const listeners = listenersByToolCallId.get(toolCallId)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function drainToolOutputNotifications(): void {
  if (dirtySegmentsByToolCallId.size > 0) {
    for (const toolCallId of Array.from(dirtySegmentsByToolCallId.keys())) {
      materializeDirtyToolOutput(toolCallId)
    }
  }
  if (pendingNotifyIds.size === 0) return
  const ids = Array.from(pendingNotifyIds)
  pendingNotifyIds.clear()
  for (const toolCallId of ids) {
    emitToolOutput(toolCallId)
  }
}

const notifyBatcher = createFrameBatcher(drainToolOutputNotifications)

function flushToolOutputNotifications(): void {
  notifyBatcher.flush()
}

type BoundedStreamResult = {
  readonly text: string
  readonly truncated: boolean
}

type BoundedChunksResult = {
  readonly chunks: readonly ToolLiveOutputChunk[]
  readonly truncated: boolean
}

function scheduleToolOutputNotify(toolCallId: string): void {
  pendingNotifyIds.add(toolCallId)
  notifyBatcher.schedule()
}

function appendBoundedStream(current: string, delta: string): BoundedStreamResult {
  if (!delta) return { text: current, truncated: false }
  const combined = current + delta
  if (combined.length <= MAX_TOOL_OUTPUT_STREAM_CHARS) {
    return { text: combined, truncated: false }
  }
  return {
    text: combined.slice(combined.length - MAX_TOOL_OUTPUT_STREAM_CHARS),
    truncated: true
  }
}

function appendBoundedChunks(
  current: readonly ToolLiveOutputChunk[] | undefined,
  stream: 'stdout' | 'stderr',
  delta: string
): BoundedChunksResult {
  const previous = current ?? []
  const next = previous.slice()
  let remaining = delta

  while (remaining.length > 0) {
    const last = next.at(-1)
    if (last && last.stream === stream && last.text.length < TOOL_OUTPUT_SLAB_CHARS) {
      const space = TOOL_OUTPUT_SLAB_CHARS - last.text.length
      const piece = remaining.slice(0, space)
      remaining = remaining.slice(piece.length)
      next[next.length - 1] = Object.freeze({
        stream,
        text: last.text + piece
      })
    } else {
      const piece = remaining.slice(0, TOOL_OUTPUT_SLAB_CHARS)
      remaining = remaining.slice(piece.length)
      next.push(Object.freeze({ stream, text: piece }))
    }
  }

  let truncated = false
  if (next.length > MAX_TOOL_OUTPUT_CHUNKS) {
    next.splice(0, next.length - MAX_TOOL_OUTPUT_CHUNKS)
    truncated = true
  }

  let totalChars = 0
  for (const chunk of next) totalChars += chunk.text.length
  while (totalChars > MAX_TOOL_OUTPUT_STREAM_CHARS && next.length > 1) {
    const dropped = next.shift()
    if (dropped) totalChars -= dropped.text.length
    truncated = true
  }
  if (totalChars > MAX_TOOL_OUTPUT_STREAM_CHARS && next.length === 1) {
    const only = next[0]
    next[0] = Object.freeze({
      stream: only.stream,
      text: only.text.slice(only.text.length - MAX_TOOL_OUTPUT_STREAM_CHARS)
    })
    truncated = true
  }

  return { chunks: Object.freeze(next), truncated }
}

function setOutputLru(toolCallId: string, next: ToolLiveOutput): string | undefined {
  outputByToolCallId.delete(toolCallId)
  outputByToolCallId.set(toolCallId, next)

  if (outputByToolCallId.size <= MAX_TRACKED_TOOL_OUTPUTS) return undefined
  const oldestKey = outputByToolCallId.keys().next().value
  if (oldestKey !== undefined && oldestKey !== toolCallId) {
    outputByToolCallId.delete(oldestKey)
    dirtySegmentsByToolCallId.delete(oldestKey)
    pendingNotifyIds.delete(oldestKey)
    return oldestKey
  }
  return undefined
}

function materializeDirtyToolOutput(toolCallId: string): void {
  const segments = dirtySegmentsByToolCallId.get(toolCallId)
  if (!segments || segments.length === 0) return
  dirtySegmentsByToolCallId.delete(toolCallId)

  const current = outputByToolCallId.get(toolCallId)
  let preview = current?.preview ?? ''
  let stdout = current?.stdout ?? ''
  let stderr = current?.stderr ?? ''
  let chunks = current?.chunks
  let truncated = current?.truncated ?? false
  let lastStream = current?.lastStream
  let nestedCall = current?.nestedCall

  for (const segment of segments) {
    if (segment.nestedCall) nestedCall = segment.nestedCall
    if (!segment.text) continue
    lastStream = segment.stream
    if (segment.stream === 'preview') {
      const updated = appendBoundedStream(preview, segment.text)
      preview = updated.text
      truncated = truncated || updated.truncated
    } else if (segment.stream === 'stdout') {
      const updated = appendBoundedStream(stdout, segment.text)
      stdout = updated.text
      truncated = truncated || updated.truncated
      const updatedChunks = appendBoundedChunks(chunks, 'stdout', segment.text)
      chunks = updatedChunks.chunks
      truncated = truncated || updatedChunks.truncated
    } else {
      const updated = appendBoundedStream(stderr, segment.text)
      stderr = updated.text
      truncated = truncated || updated.truncated
      const updatedChunks = appendBoundedChunks(chunks, 'stderr', segment.text)
      chunks = updatedChunks.chunks
      truncated = truncated || updatedChunks.truncated
    }
  }

  const next: ToolLiveOutput = Object.freeze({
    chunks,
    preview,
    stderr,
    stdout,
    lastStream,
    nestedCall,
    truncated
  })

  const evictedId = setOutputLru(toolCallId, next)
  if (evictedId) {
    emitToolOutput(evictedId)
  }
}

/** Appends a live streaming output delta for `toolCallId` with frame-coalesced subscriber notification. */
function appendToolOutputDelta(
  toolCallId: string,
  stream: ToolOutputStreamKind,
  text: string,
  nestedCall?: ToolOutputNestedCall
): void {
  if (!toolCallId || (!text && !nestedCall)) return
  let queue = dirtySegmentsByToolCallId.get(toolCallId)
  if (!queue) {
    if (
      !outputByToolCallId.has(toolCallId) &&
      outputByToolCallId.size + dirtySegmentsByToolCallId.size >= MAX_TRACKED_TOOL_OUTPUTS
    ) {
      const oldestDirtyKey = dirtySegmentsByToolCallId.keys().next().value
      if (oldestDirtyKey !== undefined && oldestDirtyKey !== toolCallId) {
        materializeDirtyToolOutput(oldestDirtyKey)
      }
    }
    queue = [{ stream, text, nestedCall }]
    dirtySegmentsByToolCallId.set(toolCallId, queue)
  } else {
    const last = queue[queue.length - 1]
    if (last && last.stream === stream) {
      last.text += text
      if (nestedCall) last.nestedCall = nestedCall
    } else {
      queue.push({ stream, text, nestedCall })
    }
  }
  scheduleToolOutputNotify(toolCallId)
}

/** Clears live streaming output for a settled tool call and notifies subscribers synchronously. */
function clearToolOutput(toolCallId: string): void {
  if (!toolCallId) return
  pendingNotifyIds.delete(toolCallId)
  const hadDirty = dirtySegmentsByToolCallId.delete(toolCallId)
  if (outputByToolCallId.delete(toolCallId) || hadDirty) {
    emitToolOutput(toolCallId)
  }
}

/** Clears live streaming outputs for all tool calls belonging to a finished or cancelled turn. */
function clearSessionToolOutputs(toolCallIds: Iterable<string>): void {
  for (const toolCallId of toolCallIds) {
    clearToolOutput(toolCallId)
  }
}

function getToolLiveOutput(toolCallId: string | null | undefined): ToolLiveOutput | undefined {
  if (!toolCallId) return undefined
  if (dirtySegmentsByToolCallId.has(toolCallId)) {
    materializeDirtyToolOutput(toolCallId)
  }
  return outputByToolCallId.get(toolCallId)
}

function subscribeToolLiveOutput(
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

function useToolLiveOutput(toolCallId: string | null | undefined): ToolLiveOutput | undefined {
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeToolLiveOutput(toolCallId, listener),
    [toolCallId]
  )
  const getSnapshot = React.useCallback(() => getToolLiveOutput(toolCallId), [toolCallId])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Test-only seam to clear live tool output state across Vitest cases without `vi.mock`. */
function resetToolOutputStoreForTests(): void {
  notifyBatcher.cancel()
  pendingNotifyIds.clear()
  const affectedIds = new Set<string>([
    ...outputByToolCallId.keys(),
    ...dirtySegmentsByToolCallId.keys(),
    ...listenersByToolCallId.keys()
  ])
  outputByToolCallId.clear()
  dirtySegmentsByToolCallId.clear()
  for (const toolCallId of affectedIds) {
    emitToolOutput(toolCallId)
  }
}

export {
  appendToolOutputDelta,
  clearSessionToolOutputs,
  clearToolOutput,
  flushToolOutputNotifications,
  getToolLiveOutput,
  MAX_TOOL_OUTPUT_CHUNKS,
  MAX_TOOL_OUTPUT_STREAM_CHARS,
  MAX_TRACKED_TOOL_OUTPUTS,
  resetToolOutputStoreForTests,
  subscribeToolLiveOutput,
  TOOL_OUTPUT_SLAB_CHARS,
  type ToolLiveOutput,
  type ToolLiveOutputChunk,
  type ToolOutputStreamKind,
  useToolLiveOutput
}
