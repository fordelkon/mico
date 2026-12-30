import type { ChatProviderStreamInput } from '@mico/ai-providers'
import {
  estimatePreparedContextTokens,
  type EstimateContextOptions
} from '@mico/coding-agent/primitives'
import { HOT_OBSERVATION_MIN_BYTES, HOT_WINDOW_STEPS } from '../observations/observations'
import {
  enforceBudgetAndArchive,
  finalizeHistory,
  type PreparedProviderInput,
  type TurnInput
} from './compression/budget-projection'
import { computeToolPartOccurrences, projectToolHistory } from './compression/ingest-caps'
import { PHASE2_SAWTOOTH_TARGET_RATIO } from './compression/sawtooth-eviction'
import {
  type ActiveContextFold,
  applyMessageRangeFolds,
  computeToolBatchDistances,
  recordRangeFoldTraces,
  snipSupersededExplorations,
  type SnipSupersededOptions,
  type SnipSupersededResult
} from './compression/snip-and-archive'

/** Budget checks may run for multiple candidate histories before a step is selected. */
function estimateTurnInput(input: Omit<TurnInput, 'trace'>): PreparedProviderInput['measurement'] {
  const { toolContext } = input
  return prepareTurnInput({
    ...input,
    toolContext: toolContext && {
      ...toolContext,
      observations: toolContext.observations?.forkForEstimate()
    }
  }).measurement
}

/**
 * Projects accepted history into one provider request across the 4-stage working-view
 * compression pipeline (Stage 4 range folds -> Stage 1 ingest/dedup/idle-TTL sweep ->
 * Stage 3 zero-LLM snip -> Stage 2 sawtooth eviction + write archival -> OpenAI
 * Responses anchor hygiene). Source lifetimes and durable rows belong to the caller.
 */
function prepareTurnInput(input: TurnInput): PreparedProviderInput {
  input.signal.throwIfAborted()
  const observations = input.toolContext?.observations
  const calibrationOptions: EstimateContextOptions | undefined =
    input.calibrationFactor !== undefined
      ? { calibrationFactor: input.calibrationFactor }
      : undefined
  const rangeFolded = applyMessageRangeFolds(input.history, input.activeFolds, observations)
  const history = input.prepareMessages(rangeFolded.messages, rangeFolded.mapIndex)
  const occurrences = computeToolPartOccurrences(history, observations)
  const batchInfo = computeToolBatchDistances(history)
  const retroactivelyMutatedIndices = new Set<number>()
  if (rangeFolded.newlyFolded) {
    retroactivelyMutatedIndices.add(0)
  }
  const idleReclaimed = { tokens: 0 }
  const archivedTracker = { count: 0 }
  const trace = input.trace

  const request: ChatProviderStreamInput = {
    messages: projectToolHistory(
      history,
      input.toolContext,
      input.idleTtlExpired,
      occurrences,
      retroactivelyMutatedIndices,
      batchInfo,
      input.stepIndex,
      idleReclaimed,
      input.activeFolds,
      archivedTracker,
      trace
    ),
    thinkingEffort: input.thinkingEffort,
    signal: input.signal
  }
  if (trace && rangeFolded.foldedSpans.length > 0) {
    recordRangeFoldTraces(request.messages, rangeFolded.foldedSpans, trace)
  }
  if (input.toolContext && input.toolsAllowed !== false) {
    request.tools = input.toolContext.definitions
  }

  let measurement = estimatePreparedContextTokens(
    request.messages,
    request.tools,
    calibrationOptions
  )
  const tokensAfterInitialProject = measurement.estimatedInputTokens

  // Stage 3 — Zero-LLM Snip runs on explicit request or idle sweeps before budget checks.
  if (input.snipSuperseded || input.idleTtlExpired) {
    snipSupersededExplorations(request.messages, {
      observations,
      occurrences,
      retroactivelyMutatedIndices,
      measurement,
      trace
    })
  }

  const budget = input.applicationInputBudgetTokens
  if (budget) {
    measurement = enforceBudgetAndArchive({
      request,
      initialMeasurement: measurement,
      budget,
      history,
      toolContext: input.toolContext,
      idleTtlExpired: input.idleTtlExpired,
      occurrences,
      retroactivelyMutatedIndices,
      batchInfo,
      stepIndex: input.stepIndex,
      activeFolds: input.activeFolds,
      archivedTracker,
      calibrationOptions,
      trace
    })
  }

  if (archivedTracker.count > 0) {
    measurement.archivedToolInputs = archivedTracker.count
  }
  const shortened = finalizeHistory(
    history,
    request.messages,
    retroactivelyMutatedIndices,
    observations,
    trace
  )
  if (shortened) measurement.shortenedToolResults = shortened
  const reclaimedObservationTokens =
    idleReclaimed.tokens + Math.max(0, tokensAfterInitialProject - measurement.estimatedInputTokens)
  return { request, measurement, reclaimedObservationTokens }
}

export {
  prepareTextInput,
  ProviderInputLimitExceeded,
  renderSummarySource,
  type SummaryRun,
  type SummarySourceMessage
} from '@mico/coding-agent/primitives'
export {
  HOT_OBSERVATION_MIN_BYTES,
  HOT_WINDOW_STEPS,
  PHASE2_SAWTOOTH_TARGET_RATIO,
  estimateTurnInput,
  prepareTurnInput,
  snipSupersededExplorations
}
export type {
  ActiveContextFold,
  PreparedProviderInput,
  SnipSupersededOptions,
  SnipSupersededResult,
  TurnInput
}
