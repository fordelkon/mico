import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import { toProviderCheckpointContext } from '../../context/provider-messages'
import type { SessionCompactor } from './compactor'
import type { SessionStore } from '../../session/session-store'
import { ContextAdmissionError, ContextBudgetExceeded } from '../turn/failure'

const DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS = 48_000

interface PendingContextOptions {
  sessionId: string
  budget: number | false
  captured: {
    estimate: (replay: ChatProviderMessage[], thinkingEffort: ThinkingSelection) => number
  }
  replay: () => ReturnType<SessionStore['previewTurn']>['replayMessages']
  runtime: Pick<SessionStore, 'getCompactionSource' | 'getLatestCheckpointCoverage'>
  compactor: Pick<SessionCompactor, 'compact'> | undefined
  thinkingEffort: ThinkingSelection
  signal: AbortSignal
}

/** At most one bounded compaction; acceptance and pinning happen only after this returns. */
async function compactPendingContext(options: PendingContextOptions): Promise<void> {
  const { sessionId, budget, captured, replay, runtime, compactor, thinkingEffort, signal } =
    options
  if (budget === false) return
  const estimate = (): number => captured.estimate(replay(), thinkingEffort)
  let estimated = estimate()
  if (estimated <= budget) return
  const source = runtime.getCompactionSource(sessionId)
  if (
    compactor &&
    source &&
    source.throughSequence > runtime.getLatestCheckpointCoverage(sessionId)
  ) {
    const outcome = await compactor.compact(sessionId, {
      trigger: 'auto',
      signal,
      canRetainTail: (tail, maxSummaryChars) => {
        const projected = [
          toProviderCheckpointContext(''),
          ...tail,
          ...replay().slice(source.messages.length)
        ]
        // JSON checkpoint escaping can expand one character to six ASCII bytes.
        // Reserve its worst-case heuristic cost, plus all captured request context.
        const summaryReserve = Math.ceil((maxSummaryChars * 6) / 4)
        return captured.estimate(projected, thinkingEffort) + summaryReserve <= budget
      }
    })
    signal.throwIfAborted()
    if (outcome.status !== 'accepted')
      throw new ContextAdmissionError(
        outcome.status === 'failed'
          ? `Automatic compaction failed before the request was accepted. ${outcome.message}`
          : 'Automatic compaction was cancelled before the request was accepted.'
      )
    estimated = estimate()
    if (estimated <= budget) return
  }
  throw new ContextBudgetExceeded(estimated, budget)
}

function validateApplicationInputBudget(value: number | false): number | false {
  if (value !== false && (!Number.isSafeInteger(value) || value <= 0))
    throw new Error('The application input budget must be a positive safe integer or false.')
  return value
}

export {
  compactPendingContext,
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  validateApplicationInputBudget
}
