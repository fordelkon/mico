import * as React from 'react'

const MAX_TRACKED_TOOL_OUTPUTS = 64
const MAX_TOOL_OUTPUT_STREAM_CHARS = 256 * 1024
const MAX_TOOL_OUTPUT_CHUNKS = 512

type ToolOutputStreamKind = 'preview' | 'stderr' | 'stdout'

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
  readonly truncated: boolean
}

const outputByToolCallId = new Map<string, ToolLiveOutput>()
const listenersByToolCallId = new Map<string, Set<() => void>>()
const pendingNotifyIds = new Set<string>()
let notifyFrameId: number | null = null

function emitToolOutput(toolCallId: string): void {
  const listeners = listenersByToolCallId.get(toolCallId)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function flushToolOutputNotifications(): void {
  if (notifyFrameId !== null) {
    globalThis.cancelAnimationFrame?.(notifyFrameId)
    notifyFrameId = null
  }
  if (pendingNotifyIds.size === 0) return
  const ids = Array.from(pendingNotifyIds)
  pendingNotifyIds.clear()
  for (const toolCallId of ids) {
    emitToolOutput(toolCallId)
  }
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
  const scheduleFrame = globalThis.requestAnimationFrame
  if (!scheduleFrame) {
    emitToolOutput(toolCallId)
    return
  }
  pendingNotifyIds.add(toolCallId)
  if (notifyFrameId === null) {
    notifyFrameId = scheduleFrame(() => {
      notifyFrameId = null
      flushToolOutputNotifications()
    })
  }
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
  const last = previous.at(-1)
  let next: ToolLiveOutputChunk[]
  if (last && last.stream === stream) {
    const mergedText = last.text + delta
    next = previous.slice(0, -1)
    next.push(
      Object.freeze({
        stream,
        text:
          mergedText.length > MAX_TOOL_OUTPUT_STREAM_CHARS
            ? mergedText.slice(mergedText.length - MAX_TOOL_OUTPUT_STREAM_CHARS)
            : mergedText
      })
    )
  } else {
    next = [...previous, Object.freeze({ stream, text: delta })]
  }

  let truncated = false
  if (next.length > MAX_TOOL_OUTPUT_CHUNKS) {
    next = next.slice(next.length - MAX_TOOL_OUTPUT_CHUNKS)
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
    pendingNotifyIds.delete(oldestKey)
    return oldestKey
  }
  return undefined
}

/** Appends a live streaming output delta for `toolCallId` with rAF-coalesced subscriber notification. */
function appendToolOutputDelta(
  toolCallId: string,
  stream: ToolOutputStreamKind,
  text: string
): void {
  if (!toolCallId || !text) return
  const current = outputByToolCallId.get(toolCallId)
  const basePreview = current?.preview ?? ''
  const baseStdout = current?.stdout ?? ''
  const baseStderr = current?.stderr ?? ''
  let truncated = current?.truncated ?? false

  let preview = basePreview
  let stdout = baseStdout
  let stderr = baseStderr
  if (stream === 'preview') {
    const updated = appendBoundedStream(basePreview, text)
    preview = updated.text
    truncated = truncated || updated.truncated
  } else if (stream === 'stdout') {
    const updated = appendBoundedStream(baseStdout, text)
    stdout = updated.text
    truncated = truncated || updated.truncated
  } else {
    const updated = appendBoundedStream(baseStderr, text)
    stderr = updated.text
    truncated = truncated || updated.truncated
  }

  let chunks = current?.chunks
  if (stream === 'stdout' || stream === 'stderr') {
    const updatedChunks = appendBoundedChunks(chunks, stream, text)
    chunks = updatedChunks.chunks
    truncated = truncated || updatedChunks.truncated
  }

  const next: ToolLiveOutput = Object.freeze({
    chunks,
    preview,
    stderr,
    stdout,
    lastStream: stream,
    truncated
  })

  const evictedId = setOutputLru(toolCallId, next)
  scheduleToolOutputNotify(toolCallId)
  if (evictedId) {
    emitToolOutput(evictedId)
  }
}

/** Clears live streaming output for a settled tool call and notifies subscribers synchronously. */
function clearToolOutput(toolCallId: string): void {
  if (!toolCallId) return
  pendingNotifyIds.delete(toolCallId)
  if (outputByToolCallId.delete(toolCallId)) {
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
  if (notifyFrameId !== null) {
    globalThis.cancelAnimationFrame?.(notifyFrameId)
    notifyFrameId = null
  }
  pendingNotifyIds.clear()
  const affectedIds = new Set<string>([
    ...outputByToolCallId.keys(),
    ...listenersByToolCallId.keys()
  ])
  outputByToolCallId.clear()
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
  type ToolLiveOutput,
  type ToolLiveOutputChunk,
  type ToolOutputStreamKind,
  useToolLiveOutput
}
