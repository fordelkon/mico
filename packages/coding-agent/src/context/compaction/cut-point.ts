import type { ChatProviderMessage } from '@mico/ai-providers'
import { estimatePreparedContextTokens } from '../context-estimator'

interface CutPointResult {
  cutIndex: number
  toSummarize: ChatProviderMessage[]
  toKeep: ChatProviderMessage[]
  isSplitTurn: boolean
  turnPrefix: ChatProviderMessage[]
}

function estimateMessageTokens(message: ChatProviderMessage): number {
  return estimatePreparedContextTokens([message]).estimatedInputTokens
}

/** Tool messages must never start a kept suffix because their preceding assistant tool-call would be separated. */
function isValidCutPoint(message: ChatProviderMessage): boolean {
  return message.role !== 'tool'
}

/**
 * Selects a safe compaction cut point that never splits an assistant tool-call
 * message from its paired `role: 'tool'` results, and marks mid-turn cuts on an
 * assistant message as `isSplitTurn` with its preceding `turnPrefix`.
 */
function findSafeCutPoint(
  messages: readonly ChatProviderMessage[],
  options: { keepRecentTokens: number }
): CutPointResult {
  if (messages.length === 0) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  const keepRecentTokens = Number.isFinite(options.keepRecentTokens) ? options.keepRecentTokens : 0
  if (keepRecentTokens <= 0) {
    return {
      cutIndex: messages.length,
      toSummarize: [...messages],
      toKeep: [],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  let accumulatedTokens = 0
  let targetIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    accumulatedTokens += estimateMessageTokens(messages[index])
    if (accumulatedTokens >= keepRecentTokens) {
      targetIndex = index
      break
    }
  }

  if (targetIndex === -1) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [...messages],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  let cutIndex = -1
  for (let index = targetIndex; index < messages.length; index += 1) {
    if (isValidCutPoint(messages[index])) {
      cutIndex = index
      break
    }
  }

  // Trailing tool results leave no valid cut point at or after targetIndex; walk backwards
  // to the nearest valid boundary so the tool result stays paired with its assistant tool-call.
  if (cutIndex === -1) {
    for (let index = targetIndex - 1; index >= 0; index -= 1) {
      if (isValidCutPoint(messages[index])) {
        cutIndex = index
        break
      }
    }
  }

  if (cutIndex === -1) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [...messages],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  const cutMessage = messages[cutIndex]
  if (cutMessage?.role === 'assistant') {
    let turnStartIndex = -1
    for (let index = cutIndex - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'user') {
        turnStartIndex = index
        break
      }
    }
    if (turnStartIndex !== -1 && turnStartIndex < cutIndex) {
      return {
        cutIndex,
        toSummarize: messages.slice(0, turnStartIndex),
        toKeep: messages.slice(cutIndex),
        isSplitTurn: true,
        turnPrefix: messages.slice(turnStartIndex, cutIndex)
      }
    }
  }

  return {
    cutIndex,
    toSummarize: messages.slice(0, cutIndex),
    toKeep: messages.slice(cutIndex),
    isSplitTurn: false,
    turnPrefix: []
  }
}

export type { CutPointResult }
export { estimateMessageTokens, findSafeCutPoint }

// Re-export moved compaction section parsers, knowledge triage, and economics helpers
// so external callers importing from `./cut-point` stay 100% compatible.
export type {
  ExtractTypedConstraintsOptions,
  KnowledgeClass,
  TypedConstraint
} from './constraint-triage'
export {
  MAX_PINNED_CONSTRAINT_CHARS,
  classifyKnowledgeEntry,
  extractPinnedConstraints,
  extractTypedConstraints,
  isInterrogativeClause
} from './constraint-triage'
export type {
  CompactionEconomicsDecision,
  CompactionEconomicsInput,
  ShouldTriggerCompactionInput
} from './economics'
export {
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  MIN_COMPACTION_ROI_REMAINING_STEPS,
  evaluateCompactionEconomics,
  resolveCacheWriteReadRatio,
  resolveCompactionLimits,
  shouldTriggerCompaction
} from './economics'
export type { EvictionLandmarksResult } from './history-extractors'
export { extractEvictionLandmarks, extractVerifiedDeadEnds } from './history-extractors'
export type { SerializedFileOperations } from './section-parsers'
export {
  MAX_EVICTION_LANDMARKS,
  MAX_VERIFIED_DEAD_ENDS,
  extractFileOperations,
  formatEvictionLandmarksSection,
  formatFileOperationsSection,
  formatPinnedConstraintsSection,
  formatVerifiedDeadEndsSection,
  parseEvictionLandmarksSection,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  parseSessionConstraintsSection,
  parseVerifiedDeadEndsSection,
  stripEvictionLandmarksSection,
  stripFileOperationsSection,
  stripPinnedConstraintsSection,
  stripVerifiedDeadEndsSection
} from './section-parsers'
