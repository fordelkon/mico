import { type ChatProviderMessage, safeParseJsonObject } from '@mico/ai-providers'
import type { ContextMeasurement } from '@mico/protocol'
import * as z from 'zod'
import { normalizeRelativePath, parseFilePathArgument } from '../../workspace/fs/tracked-path'
import {
  addContextMeasurementBucket,
  clampCalibrationFactor,
  estimateTextTokens,
  scaleCalibratedTokenCount
} from '../context-estimator'
import { formatObservationHandleRef } from '../observations/handle-codec'
import type { TurnObservations } from '../observations/observations'
import type { ProjectionTraceCollector } from '../projection/trace-collector'

const ReadSliceArgsSchema = z.object({
  offset: z.number().int().optional(),
  limit: z.number().int().optional()
})
const SearchArgsSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional()
})

interface SnipSupersededOptions {
  observations?: TurnObservations
  occurrences?: ReadonlyMap<number, readonly number[]>
  retroactivelyMutatedIndices?: Set<number>
  measurement?: ContextMeasurement
  calibrationFactor?: number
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
    const filePath = parseFilePathArgument(argumentsJson, { normalize: true })
    if (!filePath) return undefined
    const parsedSlice = ReadSliceArgsSchema.safeParse(safeParseJsonObject(argumentsJson))
    if (!parsedSlice.success) return undefined
    const normalizedPath = normalizeRelativePath(filePath.trim())
    const sliceKey = `${parsedSlice.data.offset ?? ''}:${parsedSlice.data.limit ?? ''}`
    return {
      kind: 'read',
      filePath: normalizedPath,
      exactKey: `Read:${normalizedPath}:${sliceKey}`,
      label: normalizedPath
    }
  }
  if (toolName === 'Write' || toolName === 'Edit') {
    const filePath = parseFilePathArgument(argumentsJson, { normalize: true })
    if (!filePath) return undefined
    const normalizedPath = normalizeRelativePath(filePath.trim())
    return {
      kind: 'write',
      filePath: normalizedPath,
      exactKey: `Write:${normalizedPath}`,
      label: normalizedPath
    }
  }
  if (toolName === 'Glob' || toolName === 'Grep') {
    const parsed = SearchArgsSchema.safeParse(safeParseJsonObject(argumentsJson))
    if (!parsed.success) return undefined
    const normalizedPath = parsed.data.path
      ? normalizeRelativePath(parsed.data.path.trim())
      : undefined
    return {
      kind: toolName === 'Glob' ? 'glob' : 'grep',
      filePath: normalizedPath,
      exactKey: `${toolName}:${parsed.data.pattern}:${normalizedPath ?? ''}`,
      label: normalizedPath
        ? `"${parsed.data.pattern}" in ${normalizedPath}`
        : `"${parsed.data.pattern}"`
    }
  }
  return undefined
}

/**
 * Pass 3 — Zero-LLM Snip: conservatively collapses older completed read-only
 * `Glob`/`Grep`/`Read` tool results whose exact file/path was subsequently edited
 * or re-read into compact 1-line receipts with CAS handles, strictly monotonically
 * latched in `TurnObservations` so they never re-inflate on subsequent steps.
 */
function snipSupersededExplorations(
  messages: ChatProviderMessage[],
  options: SnipSupersededOptions = {}
): SnipSupersededResult {
  const {
    observations,
    occurrences,
    retroactivelyMutatedIndices,
    measurement,
    calibrationFactor,
    trace
  } = options
  const effectiveFactor = clampCalibrationFactor(calibrationFactor)
  const { lastToolMessageIndex } = computeToolBatchDistances(messages)
  if (lastToolMessageIndex <= 0) return { snippedCount: 0, reclaimedTokens: 0 }

  // Index call targets by toolCallId and track the latest completed/settled message index per key/path.
  const callTargets = new Map<string, CallTargetKey>()
  const latestMutationByPath = new Map<string, number>()
  const latestReadByExactKey = new Map<string, number>()
  const latestReadByPath = new Map<string, number>()
  const latestSearchByExactKey = new Map<string, number>()

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const message = messages[msgIndex]
    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call') continue
        const target = parseCallTargetKey(part.toolName, part.argumentsJson)
        if (target) callTargets.set(part.toolCallId, target)
      }
    } else if (message.role === 'tool') {
      for (const part of message.parts) {
        if (part.isError) continue
        const target = callTargets.get(part.toolCallId)
        if (!target) continue
        if (target.kind === 'write' && target.filePath) {
          latestMutationByPath.set(target.filePath, msgIndex)
        } else if (target.kind === 'read' && target.filePath) {
          latestReadByExactKey.set(target.exactKey, msgIndex)
          latestReadByPath.set(target.filePath, msgIndex)
        } else if (target.kind === 'glob' || target.kind === 'grep') {
          latestSearchByExactKey.set(target.exactKey, msgIndex)
        }
      }
    }
  }

  let snippedCount = 0
  let reclaimedTokens = 0

  for (let msgIndex = 0; msgIndex < lastToolMessageIndex; msgIndex += 1) {
    const message = messages[msgIndex]
    if (message.role !== 'tool') continue
    const partOccurrences = occurrences?.get(msgIndex)
    let modifiedMessage = false
    const updatedParts = message.parts.map((part, partIndex) => {
      if (part.isError) return part
      if (part.toolName !== 'Read' && part.toolName !== 'Glob' && part.toolName !== 'Grep') {
        return part
      }
      const target = callTargets.get(part.toolCallId)
      if (!target) return part

      let reason: string | undefined
      if (target.kind === 'read' && target.filePath) {
        const mutatedLater = (latestMutationByPath.get(target.filePath) ?? -1) > msgIndex
        const rereadExact = (latestReadByExactKey.get(target.exactKey) ?? -1) > msgIndex
        const rereadPath = (latestReadByPath.get(target.filePath) ?? -1) > msgIndex
        if (mutatedLater) reason = 'superseded by later edit'
        else if (rereadExact || rereadPath) reason = 'superseded by later read'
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

      const occurrence = partOccurrences?.[partIndex] ?? 0
      const existingSnip = observations?.getLatchedSnip(part, occurrence)
      if (existingSnip !== undefined) {
        if (part.output === existingSnip) return part
        trace?.recordSnip(msgIndex, partIndex, {
          rawBytes: Buffer.byteLength(part.output, 'utf8'),
          originalTokens: estimateTextTokens(part.output),
          artifactHandle: observations?.index(part),
          latchedFromPriorStep: true
        })
        modifiedMessage = true
        return { ...part, output: existingSnip }
      }

      const handle = observations?.index(part)
      const handleSuffix = handle ? ` ${formatObservationHandleRef(handle)}` : ''
      const receipt = `[Snipped ${part.toolName} ${target.label} (${reason}).${handleSuffix}]`
      if (Buffer.byteLength(part.output, 'utf8') <= Buffer.byteLength(receipt, 'utf8')) {
        return part
      }

      const rawBytes = Buffer.byteLength(part.output, 'utf8')
      const beforeTokens = estimateTextTokens(part.output)
      const afterTokens = estimateTextTokens(receipt)
      if (afterTokens >= beforeTokens) return part

      observations?.latchSnip(part, receipt, occurrence)
      retroactivelyMutatedIndices?.add(msgIndex)
      trace?.recordSnip(msgIndex, partIndex, {
        rawBytes,
        originalTokens: beforeTokens,
        artifactHandle: handle,
        latchedFromPriorStep: false
      })
      modifiedMessage = true
      snippedCount += 1
      const rawSaved = beforeTokens - afterTokens
      const saved =
        effectiveFactor === 1 ? rawSaved : scaleCalibratedTokenCount(rawSaved, effectiveFactor)
      reclaimedTokens += saved
      if (measurement) {
        addContextMeasurementBucket(measurement, 'toolObservations', -saved)
      }
      return { ...part, output: receipt }
    })

    if (modifiedMessage) {
      messages[msgIndex] = { ...message, parts: updatedParts }
    }
  }

  return { snippedCount, reclaimedTokens }
}

export { computeToolBatchDistances, snipSupersededExplorations }
export type { SnipSupersededOptions, SnipSupersededResult, ToolBatchDistances }
