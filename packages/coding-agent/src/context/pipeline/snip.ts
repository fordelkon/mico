import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import type { ContextMeasurement } from '@mico/protocol'
import { normalizeRelativePath } from '../../workspace/fs/tracked-path'
import { addContextMeasurementBucket, estimateTextTokens } from '../budget/estimator'
import { formatObservationHandleRef } from '../observations/handle-codec'
import type { TurnObservations } from '../observations/projection-state'
import type { ProjectionTraceCollector } from '../diagnostics/trace-collector'
import {
  parseReadSliceArgs,
  parseSearchTarget,
  parseToolCallTargetArgs
} from '../observations/tool-call-args'

interface SnipSupersededOptions {
  /** Aligned pre-projection history used for observation identity and recovery. */
  history?: readonly ChatProviderMessage[]
  protectedParts?: Set<ChatProviderToolResultPart>
  observations?: TurnObservations
  occurrences?: ReadonlyMap<number, readonly number[]>
  retroactivelyMutatedIndices?: Set<number>
  measurement?: ContextMeasurement
  batchInfo?: ToolBatchDistances
  trace?: ProjectionTraceCollector
}

interface SnipSupersededResult {
  snippedCount: number
  reclaimedTokens: number
}

interface ToolBatchDistances {
  readonly distances: ReadonlyMap<number, number>
  readonly totalToolBatches: number
  readonly lastToolMessageIndex: number
}

interface CallTargetKey {
  readonly kind: 'read' | 'glob' | 'grep' | 'write'
  readonly filePath?: string
  readonly isFullRead?: boolean
  readonly exactKey: string
  readonly label: string
}

function computeToolBatchDistances(history: readonly ChatProviderMessage[]): ToolBatchDistances {
  const toolIndices: number[] = []
  for (let index = 0; index < history.length; index += 1) {
    if (history[index].role === 'tool') {
      toolIndices.push(index)
    }
  }
  const distances = new Map<number, number>()
  const totalToolBatches = toolIndices.length
  for (let pos = 0; pos < totalToolBatches; pos += 1) {
    distances.set(toolIndices[pos], totalToolBatches - 1 - pos)
  }
  return {
    distances,
    totalToolBatches,
    lastToolMessageIndex: totalToolBatches > 0 ? toolIndices[totalToolBatches - 1] : -1
  }
}

function parseCallTargetKey(toolName: string, argumentsJson: string): CallTargetKey | undefined {
  if (toolName === 'Read') {
    const readArgs = parseReadSliceArgs(argumentsJson)
    if (!readArgs) return undefined
    const sliceKey = `${readArgs.offset ?? ''}:${readArgs.limit ?? ''}`
    return {
      kind: 'read',
      filePath: readArgs.filePath,
      isFullRead: readArgs.isFullRead,
      exactKey: `Read:${readArgs.filePath}:${sliceKey}`,
      label: readArgs.filePath
    }
  }
  if (toolName === 'Write' || toolName === 'Edit') {
    const { filePath } = parseToolCallTargetArgs(argumentsJson)
    if (!filePath) return undefined
    const normalizedPath = normalizeRelativePath(filePath)
    return {
      kind: 'write',
      filePath: normalizedPath,
      exactKey: `Write:${normalizedPath}`,
      label: normalizedPath
    }
  }
  if (toolName === 'Glob' || toolName === 'Grep') {
    const search = parseSearchTarget(argumentsJson)
    if (!search) return undefined
    const { pattern, path: normalizedPath } = search
    return {
      kind: toolName === 'Glob' ? 'glob' : 'grep',
      filePath: normalizedPath,
      exactKey: `${toolName}:${search.key}`,
      label: normalizedPath ? `"${pattern}" in ${normalizedPath}` : `"${pattern}"`
    }
  }
  return undefined
}

/**
 * Pass 2 — Zero-LLM Snip: conservatively collapses older completed read-only
 * `Glob`/`Grep`/`Read` tool results whose exact file/path was subsequently edited
 * or re-read into compact 1-line receipts with CAS handles, strictly monotonically
 * latched in `TurnObservations` so they never re-inflate on subsequent steps.
 */
function snipSupersededExplorations(
  messages: ChatProviderMessage[],
  options: SnipSupersededOptions = {}
): SnipSupersededResult {
  const { observations, occurrences, retroactivelyMutatedIndices, measurement, batchInfo, trace } =
    options
  const { lastToolMessageIndex } = batchInfo ?? computeToolBatchDistances(messages)
  if (lastToolMessageIndex <= 0) return { snippedCount: 0, reclaimedTokens: 0 }

  // A later exchange can reuse a call ID. Bind each target when its result arrives.
  const pending = new Map<string, CallTargetKey>()
  const targetsByMessage = new Map<number, (CallTargetKey | undefined)[]>()
  const latestMutationByPath = new Map<string, number>()
  const latestReadByExactKey = new Map<string, number>()
  const latestFullReadByPath = new Map<string, number>()
  const latestSearchByExactKey = new Map<string, number>()

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const message = messages[msgIndex]
    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call') continue
        const target = parseCallTargetKey(part.toolName, part.argumentsJson)
        if (target) pending.set(part.toolCallId, target)
        else pending.delete(part.toolCallId)
      }
    } else if (message.role === 'tool') {
      const targets: (CallTargetKey | undefined)[] = []
      for (const [partIndex, part] of message.parts.entries()) {
        const target = pending.get(part.toolCallId)
        pending.delete(part.toolCallId)
        if (part.isError || !target) continue
        if (target.kind === 'write' && target.filePath) {
          latestMutationByPath.set(target.filePath, msgIndex)
          continue
        }
        if (
          msgIndex < lastToolMessageIndex &&
          (part.toolName === 'Read' || part.toolName === 'Glob' || part.toolName === 'Grep') &&
          !options.protectedParts?.has(part)
        ) {
          targets[partIndex] = target
        }
        if (target.kind === 'read' && target.filePath) {
          latestReadByExactKey.set(target.exactKey, msgIndex)
          if (target.isFullRead) {
            latestFullReadByPath.set(target.filePath, msgIndex)
          }
        } else if (target.kind === 'glob' || target.kind === 'grep') {
          latestSearchByExactKey.set(target.exactKey, msgIndex)
        }
      }
      if (targets.length) targetsByMessage.set(msgIndex, targets)
    }
  }

  let snippedCount = 0
  let reclaimedTokens = 0

  for (const [msgIndex, targets] of targetsByMessage) {
    const message = messages[msgIndex]
    if (message.role !== 'tool') continue
    const partOccurrences = occurrences?.get(msgIndex)
    let modifiedMessage = false
    const updatedParts = message.parts.map((part, partIndex) => {
      const target = targets[partIndex]
      if (!target) return part

      let reason: string | undefined
      if (target.kind === 'read' && target.filePath) {
        const mutatedLater = (latestMutationByPath.get(target.filePath) ?? -1) > msgIndex
        const rereadExact = (latestReadByExactKey.get(target.exactKey) ?? -1) > msgIndex
        const rereadFull = (latestFullReadByPath.get(target.filePath) ?? -1) > msgIndex
        if (mutatedLater) reason = 'superseded by later edit'
        else if (rereadExact || rereadFull) reason = 'superseded by later read'
      } else if (target.kind === 'glob' || target.kind === 'grep') {
        if ((latestSearchByExactKey.get(target.exactKey) ?? -1) > msgIndex) {
          reason = 'superseded by repeated search'
        } else if (
          target.kind === 'grep' &&
          target.filePath &&
          (latestMutationByPath.get(target.filePath) ?? -1) > msgIndex
        ) {
          reason = 'superseded by later edit'
        }
      }

      if (!reason) return part

      // Index the retained evidence, but charge only the change from the current preview.
      const original = options.history?.[msgIndex].parts[partIndex] ?? part
      if (original.type !== 'tool-result') return part
      const occurrence = partOccurrences?.[partIndex] ?? 0
      const existingSnip = observations?.getLatchedSnip(original, occurrence)
      if (existingSnip === part.output) return part
      const handle = observations?.index(original)
      const handleSuffix = handle ? ` ${formatObservationHandleRef(handle)}` : ''
      const receipt =
        existingSnip ?? `[Snipped ${part.toolName} ${target.label} (${reason}).${handleSuffix}]`
      if (Buffer.byteLength(part.output, 'utf8') <= Buffer.byteLength(receipt, 'utf8')) {
        return part
      }

      const beforeTokens = estimateTextTokens(part.output)
      const afterTokens = estimateTextTokens(receipt)
      if (afterTokens >= beforeTokens) return part

      if (existingSnip === undefined) observations?.latchSnip(original, receipt, occurrence)
      retroactivelyMutatedIndices?.add(msgIndex)
      trace?.recordSnip(msgIndex, partIndex, {
        rawBytes: Buffer.byteLength(original.output, 'utf8'),
        originalTokens: original === part ? beforeTokens : estimateTextTokens(original.output),
        artifactHandle: handle,
        latchedFromPriorStep: existingSnip !== undefined
      })
      modifiedMessage = true
      snippedCount += 1
      const saved = beforeTokens - afterTokens
      reclaimedTokens += saved
      if (measurement) {
        addContextMeasurementBucket(measurement, 'toolObservations', -saved)
      }
      const snipped = { ...part, output: receipt }
      options.protectedParts?.add(snipped)
      return snipped
    })

    if (modifiedMessage) {
      messages[msgIndex] = { ...message, parts: updatedParts }
    }
  }

  return { snippedCount, reclaimedTokens }
}

export { computeToolBatchDistances, snipSupersededExplorations }
export type { SnipSupersededOptions, SnipSupersededResult, ToolBatchDistances }
