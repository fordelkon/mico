import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type { ContextProjectionCompactionDecision } from '@mico/protocol'
import { findSafeCutPoint } from '../../context/compaction/cut-point'
import { TOKEN_CALIBRATION_MAX_FACTOR } from '../../context/budget/calibration'
import { estimatePreparedContextTokens } from '../../context/budget/estimator'
import { toProviderCheckpointContext } from '../../context/assembly/provider-messages'
import type { SessionStore } from '../../ports/session-store'
import type { SessionCompactor } from './compactor'

interface MidTurnCompactionContext {
  estimateMidTurnBudget(
    history: readonly ChatProviderMessage[],
    thinkingEffort: ThinkingSelection,
    toolsAllowed: boolean,
    stepBoundary?: number
  ): {
    readonly estimatedInputTokens: number
    readonly applicationInputBudgetTokens?: number
  }
  applyMidTurnCompaction(
    retainedHandles?: readonly string[],
    compactionDecision?: ContextProjectionCompactionDecision,
    checkpointEventId?: string
  ): void
}

interface PreparedStepSnapshot {
  readonly estimatedTokens: number
  readonly applicationBudget: number | undefined
  readonly historyLength: number
  readonly toolsAllowed: boolean
}

interface MidTurnCompactionInput {
  readonly sessionId: string
  readonly runId: string
  readonly disabled: boolean
  readonly hasExtensions: boolean
  readonly effectiveThinkingEffort: ThinkingSelection
  readonly compactor?: Partial<
    Pick<SessionCompactor, 'compactMidTurn' | 'isAutoCompactionCircuitOpen'>
  >
  readonly runtime: Pick<SessionStore, 'hasUnsettledToolOutcomes'>
  readonly context: MidTurnCompactionContext
  readonly signal: AbortSignal
}

interface MidTurnCompactionController {
  recordPrepared(snapshot: PreparedStepSnapshot): void
  maybeCompact(
    history: readonly ChatProviderMessage[],
    toolsAllowed: boolean
  ): Promise<ChatProviderMessage[] | undefined>
}

function createMidTurnCompactionController(
  input: MidTurnCompactionInput
): MidTurnCompactionController {
  const {
    sessionId,
    runId,
    disabled,
    hasExtensions,
    effectiveThinkingEffort,
    compactor,
    runtime,
    context,
    signal
  } = input
  let midTurnCompacted = false
  let lastPrepared: PreparedStepSnapshot | undefined

  return {
    recordPrepared(snapshot: PreparedStepSnapshot): void {
      lastPrepared = snapshot
    },
    async maybeCompact(
      history: readonly ChatProviderMessage[],
      toolsAllowed: boolean
    ): Promise<ChatProviderMessage[] | undefined> {
      if (
        midTurnCompacted ||
        disabled ||
        !compactor?.compactMidTurn ||
        compactor.isAutoCompactionCircuitOpen?.(sessionId) ||
        runtime.hasUnsettledToolOutcomes?.(sessionId) ||
        !history.some((message) => message.role === 'tool')
      ) {
        return undefined
      }
      if (
        !hasExtensions &&
        lastPrepared !== undefined &&
        lastPrepared.applicationBudget !== undefined &&
        lastPrepared.applicationBudget > 0 &&
        lastPrepared.toolsAllowed === toolsAllowed &&
        history.length >= lastPrepared.historyLength
      ) {
        const addedMessages = history.slice(lastPrepared.historyLength)
        const addedRawTokens =
          addedMessages.length > 0
            ? estimatePreparedContextTokens(addedMessages).estimatedInputTokens
            : 0
        const upperBoundTokens =
          lastPrepared.estimatedTokens +
          Math.ceil(addedRawTokens * TOKEN_CALIBRATION_MAX_FACTOR) +
          2_048
        if (upperBoundTokens <= Math.floor(lastPrepared.applicationBudget * 0.8)) {
          return undefined
        }
      }
      const budgetCheck = context.estimateMidTurnBudget(
        history,
        effectiveThinkingEffort,
        toolsAllowed
      )
      const budget = budgetCheck.applicationInputBudgetTokens
      if (!budget || budgetCheck.estimatedInputTokens <= budget) {
        return undefined
      }
      const keepRecentTokens = Math.min(8_000, Math.max(256, Math.floor(budget * 0.25)))
      const cut = findSafeCutPoint(history, { keepRecentTokens })
      let messagesToSummarize: ChatProviderMessage[] = [...cut.toSummarize, ...cut.turnPrefix]
      let toKeep: ChatProviderMessage[] = [...cut.toKeep]

      const fitsAfterCompact = (
        summarizeCandidate: readonly ChatProviderMessage[],
        keepCandidate: readonly ChatProviderMessage[]
      ): boolean => {
        if (
          summarizeCandidate.length < 2 ||
          estimatePreparedContextTokens(summarizeCandidate).estimatedInputTokens < 256
        ) {
          return false
        }
        const keptCheck = context.estimateMidTurnBudget(
          [toProviderCheckpointContext(''), ...keepCandidate],
          effectiveThinkingEffort,
          toolsAllowed,
          1
        )
        return keptCheck.estimatedInputTokens < budget
      }

      if (!fitsAfterCompact(messagesToSummarize, toKeep)) {
        // If keeping the recent suffix still exceeds budget, fall back to summarizing all
        // settled steps while preserving any trailing user steering messages intact.
        let trailingUserStart = history.length
        while (trailingUserStart > 1 && history[trailingUserStart - 1].role === 'user') {
          trailingUserStart -= 1
        }
        messagesToSummarize = history.slice(0, trailingUserStart)
        toKeep = history.slice(trailingUserStart)
        if (!fitsAfterCompact(messagesToSummarize, toKeep)) {
          return undefined
        }
      }

      midTurnCompacted = true
      const outcome = await compactor.compactMidTurn(sessionId, {
        runId,
        messagesToSummarize,
        signal
      })
      signal.throwIfAborted()
      if (outcome.status !== 'accepted') {
        return undefined
      }
      const decision: ContextProjectionCompactionDecision = {
        outcome: 'compacted',
        effectiveTokens: budgetCheck.estimatedInputTokens,
        thresholdTokens: budget,
        reason: 'Mid-turn automatic compaction accepted'
      }
      if (outcome.checkpointEventId !== undefined) {
        context.applyMidTurnCompaction(
          outcome.retainedObservationHandles,
          decision,
          outcome.checkpointEventId
        )
      } else {
        context.applyMidTurnCompaction(outcome.retainedObservationHandles, decision)
      }
      return [toProviderCheckpointContext(outcome.summary), ...toKeep]
    }
  }
}

export { createMidTurnCompactionController }
export type { MidTurnCompactionInput }
