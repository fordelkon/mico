import type {
  ChatProviderMessage,
  ChatProviderToolCallPart,
  ChatProviderToolResultPart
} from '@mico/ai-providers'
import { parseFilePathArgument } from '../../workspace/fs/tracked-path'
import { estimateTextTokens } from '../budget/estimator'
import { formatObservationHandleRef } from '../observations/handle-codec'
import type { TurnObservations } from '../observations/projection-state'
import type { ProjectionTraceCollector } from '../diagnostics/trace-collector'

interface ArchiveSettledWritesOptions {
  /** Skip archiving settled writes whose adjacent tool message is the last tool message. */
  readonly excludeLastBatch?: boolean
  /** Precomputed index of the last tool message in `messages` (avoids rescanning when `excludeLastBatch` is true). */
  readonly lastToolMessageIndex?: number
  /** Only archive arguments larger than `minBytes` UTF-8 bytes. */
  readonly minBytes?: number
  /** Optional callback receiving the assistant message index whenever a write is archived. */
  readonly onArchivedMessageIndex?: (messageIndex: number) => void
  /** Optional projection trace collector to record `write_archived` transforms directly. */
  readonly trace?: ProjectionTraceCollector
  /** Optional secondary transform recorded alongside `write_archived` (e.g., `'idle_ttl_sweep'`). */
  readonly extraTransform?: 'idle_ttl_sweep'
}

interface CachedArchivedCallPart {
  readonly rawArgumentsJson: string
  readonly handle: string
  readonly part: ChatProviderToolCallPart
}

const archivedCallParts = new WeakMap<ChatProviderToolCallPart, CachedArchivedCallPart>()

function settledWriteFilePath(
  call: ChatProviderToolCallPart,
  result?: ChatProviderToolResultPart
): string | undefined {
  if (
    !result ||
    result.isError ||
    call.toolName !== result.toolName ||
    call.toolCallId !== result.toolCallId ||
    (call.toolName !== 'Write' && call.toolName !== 'Edit')
  ) {
    return undefined
  }
  return parseFilePathArgument(call.argumentsJson)
}

function getOrCreateArchivedCallPart(
  part: ChatProviderToolCallPart,
  handle: string,
  filePath: string
): ChatProviderToolCallPart {
  const cached = archivedCallParts.get(part)
  if (
    cached !== undefined &&
    cached.rawArgumentsJson === part.argumentsJson &&
    cached.handle === handle &&
    cached.part.toolCallId === part.toolCallId &&
    cached.part.toolName === part.toolName
  ) {
    return cached.part
  }
  const argumentsJson = JSON.stringify({
    file_path: filePath,
    archivedArguments: formatObservationHandleRef(handle)
  })
  const archivedPart: ChatProviderToolCallPart = { ...part, argumentsJson }
  archivedCallParts.set(part, {
    rawArgumentsJson: part.argumentsJson,
    handle,
    part: archivedPart
  })
  return archivedPart
}

/**
 * Monotonically re-applies all previously latched `Write`/`Edit` archival pointers onto
 * projected messages so archived file payloads never re-inflate on subsequent warm steps.
 */
function reapplyArchivedWrites(
  messages: ChatProviderMessage[],
  observations: TurnObservations,
  trace?: ProjectionTraceCollector
): number {
  if (!observations.hasArchivedWrites()) return 0
  let applied = 0
  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const message = messages[msgIndex]
    if (message.role !== 'assistant') continue
    let changed = false
    const parts = message.parts.map((part, partIndex) => {
      if (part.type !== 'tool-call') return part
      if (part.toolName !== 'Write' && part.toolName !== 'Edit') return part
      const handle = observations.getToolInputHandle(part)
      if (!observations.isWriteArchived(part.toolCallId, handle)) return part

      let archivedPart: ChatProviderToolCallPart
      const cached = archivedCallParts.get(part)
      if (
        cached !== undefined &&
        cached.rawArgumentsJson === part.argumentsJson &&
        cached.handle === handle &&
        cached.part.toolCallId === part.toolCallId &&
        cached.part.toolName === part.toolName
      ) {
        archivedPart = cached.part
      } else {
        const filePath = parseFilePathArgument(part.argumentsJson)
        if (!filePath) return part
        archivedPart = getOrCreateArchivedCallPart(part, handle, filePath)
      }

      observations.storeToolInput(part)
      if (trace) {
        trace.recordPartTransform(msgIndex, partIndex, 'write_archived', {
          rawBytes: Buffer.byteLength(part.argumentsJson, 'utf8'),
          originalTokens: estimateTextTokens(part.argumentsJson),
          artifactHandle: handle,
          latchedFromPriorStep: true
        })
      }
      changed = true
      applied += 1
      return archivedPart
    })
    if (changed) {
      messages[msgIndex] = { ...message, parts }
    }
  }
  return applied
}

/**
 * Retires settled `Write`/`Edit` tool-call payloads into CAS storage once budget pressure
 * or idle-TTL expiry demands headroom. Only successful adjacent settlements are eligible,
 * preserving `file_path`, IDs, and receipts while monotonically latching `(toolCallId, handle)`.
 */
function archiveSettledWrites(
  messages: ChatProviderMessage[],
  observations: TurnObservations,
  deficitTokens: number,
  options: ArchiveSettledWritesOptions = {}
): number {
  let deficit = deficitTokens
  let lastToolIndex = -1
  if (options.excludeLastBatch) {
    if (options.lastToolMessageIndex !== undefined) {
      lastToolIndex = options.lastToolMessageIndex
    } else {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === 'tool') {
          lastToolIndex = i
          break
        }
      }
    }
  }
  const minBytes = options.minBytes ?? 0
  let count = 0
  for (let i = 0; i < messages.length && deficit > 0; i += 1) {
    const message = messages[i]
    const results = messages[i + 1]
    if (message.role !== 'assistant' || results?.role !== 'tool') continue
    if (options.excludeLastBatch && i + 1 === lastToolIndex) continue
    let callIndex = 0
    let changed = false
    const parts = message.parts.map((part, partIndex) => {
      if (part.type !== 'tool-call') return part
      const result = results.parts[callIndex++]
      if (deficit <= 0) return part
      const filePath = settledWriteFilePath(part, result)
      if (!filePath) return part
      const rawBytes = Buffer.byteLength(part.argumentsJson, 'utf8')
      if (minBytes > 0 && rawBytes <= minBytes) return part
      const handle = observations.getToolInputHandle(part)
      const archivedPart = getOrCreateArchivedCallPart(part, handle, filePath)
      const rawTokens = estimateTextTokens(part.argumentsJson)
      const saved = rawTokens - estimateTextTokens(archivedPart.argumentsJson)
      if (saved <= 0) return part
      observations.storeToolInput(part)
      observations.latchArchivedWrite(part.toolCallId, handle)
      deficit -= saved
      count += 1
      changed = true
      if (options.trace) {
        const meta = {
          rawBytes,
          originalTokens: rawTokens,
          artifactHandle: handle,
          latchedFromPriorStep: false
        }
        options.trace.recordPartTransform(i, partIndex, 'write_archived', meta)
        if (options.extraTransform) {
          options.trace.recordPartTransform(i, partIndex, options.extraTransform, meta)
        }
      }
      return archivedPart
    })
    if (changed) {
      messages[i] = { ...message, parts }
      options.onArchivedMessageIndex?.(i)
    }
  }
  return count
}

export { archiveSettledWrites, reapplyArchivedWrites, settledWriteFilePath }
export type { ArchiveSettledWritesOptions }
