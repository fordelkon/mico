import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ThinkingSelection
} from '@mico/ai-providers'
import type { ContextMeasurement, ContextProjectionSnapshot } from '@mico/protocol/schemas'
import { estimatePreparedContextTokens, type EstimateContextOptions } from '../context-estimator'
import type { TurnObservations } from '../observations'
import type { ProjectionTraceCollector } from '../world-state/trace-collector'
import { projectToolHistory, type ToolContext } from './ingest-caps'
import { fitObservations } from './sawtooth-eviction'
import {
  type ActiveContextFold,
  recordArchivedWriteDiffs,
  snipSupersededExplorations,
  type ToolBatchDistances
} from './snip-and-archive'

// Application resource ceiling, not a claim about any provider's context window.
const MAX_SUMMARY_INPUT_BYTES = 1024 * 1024
const SUMMARY_TASK_ANCHOR = 'Write the continuation checkpoint now as plain text only.'

interface TurnInput {
  history: readonly ChatProviderMessage[]
  prepareMessages: (
    history: readonly ChatProviderMessage[],
    mapHistoryIndex?: (originalIndex: number) => number
  ) => ChatProviderMessage[]
  toolContext?: ToolContext
  toolsAllowed?: boolean
  applicationInputBudgetTokens?: number | false
  idleTtlExpired?: boolean
  /** Monotonic model-request step index used for 2-turn hot-window observation aging. */
  stepIndex?: number
  /** Optional provider-calibrated EMA token multiplier (`[0.6, 1.8]`). */
  calibrationFactor?: number
  /** Active model-initiated `FoldContext` overlays projected without mutating durable history. */
  activeFolds?: readonly ActiveContextFold[]
  /** Explicitly trigger Stage-3 zero-LLM snip of superseded read-only explorations. */
  snipSuperseded?: boolean
  /** Optional per-part transform collector for real dynamic context projection inspection. */
  trace?: ProjectionTraceCollector
  thinkingEffort: ThinkingSelection
  signal: AbortSignal
}

interface TextInput {
  purpose: 'text'
  instructions: string
  text: string
  thinkingEffort?: ThinkingSelection
  signal: AbortSignal
}

/** Cold JSONL only. Literal strings and adjacent repetitions concatenate in source order. */
type SummaryRun = string | { readonly text: string; readonly count: number }
type SummaryRuns = readonly SummaryRun[]

type SummaryPart = ChatProviderMessage['parts'][number]

interface SummarySourceMessage {
  role: ChatProviderMessage['role']
  parts: readonly (
    | SummaryPart
    | { type: 'text'; text: SummaryRuns }
    | (Omit<Extract<SummaryPart, { type: 'tool-result' }>, 'output'> & {
        output: SummaryRuns | { sameOutputAsRecord: number; sourceToolCallId: string }
      })
  )[]
  fragment?: { messageIndex: number; partIndex: number; offset: number; totalChars: number }
}

interface SummaryInput {
  purpose: 'summary'
  instructions: string
  history: readonly SummarySourceMessage[]
  previousSummary?: string
  thinkingEffort?: ThinkingSelection
  signal: AbortSignal
}

interface PreparedProviderInput {
  request: ChatProviderStreamInput
  measurement: ContextMeasurement
  /**
   * Estimated tokens freed during this projection by `idleTtlExpired` sweeps,
   * Stage-3 snipping, `fitObservations` eviction, or `archiveWrites` relative to
   * pre-eviction projection. Compaction triggers subtract this from stale
   * `lastReportedInputTokens` watermarks.
   */
  reclaimedObservationTokens: number
  /** Full redacted dynamic context projection snapshot built for live model steps. */
  projection?: ContextProjectionSnapshot
}

class ProviderInputLimitExceeded extends Error {}

interface EnforceBudgetInput {
  readonly request: ChatProviderStreamInput
  readonly initialMeasurement: ContextMeasurement
  readonly budget: number
  readonly history: readonly ChatProviderMessage[]
  readonly toolContext?: ToolContext
  readonly idleTtlExpired?: boolean
  readonly occurrences: ReadonlyMap<number, readonly number[]>
  readonly retroactivelyMutatedIndices: Set<number>
  readonly batchInfo: ToolBatchDistances
  readonly stepIndex?: number
  readonly activeFolds?: readonly ActiveContextFold[]
  readonly archivedTracker: { count: number }
  readonly calibrationOptions?: EstimateContextOptions
  readonly trace?: ProjectionTraceCollector
}

/**
 * Enforces the final application input budget under pressure:
 * 1. Stage-3 zero-LLM snip of superseded read-only explorations.
 * 2. Stage-2 sawtooth eviction (75% Phase 1 -> 85% Phase 2).
 * 3. Settled `Write`/`Edit` input archival (`archiveWrites`) followed by
 *    re-projecting recent evidence into the reclaimed headroom and a final
 *    sawtooth pass if still over budget.
 */
function enforceBudgetAndArchive(input: EnforceBudgetInput): ContextMeasurement {
  const {
    request,
    budget,
    history,
    toolContext,
    idleTtlExpired,
    occurrences,
    retroactivelyMutatedIndices,
    batchInfo,
    stepIndex,
    activeFolds,
    archivedTracker,
    calibrationOptions,
    trace
  } = input
  const observations = toolContext?.observations
  let measurement = input.initialMeasurement

  if (measurement.estimatedInputTokens > budget) {
    // Stage 3 snip runs first under budget pressure to reclaim superseded explorations cleanly.
    snipSupersededExplorations(request.messages, {
      observations,
      occurrences,
      retroactivelyMutatedIndices,
      measurement,
      trace
    })
  }
  if (measurement.estimatedInputTokens > budget) {
    fitObservations(
      request.messages,
      measurement,
      budget,
      history,
      observations,
      occurrences,
      retroactivelyMutatedIndices,
      batchInfo,
      stepIndex,
      trace
    )
  }
  if (measurement.estimatedInputTokens > budget && observations) {
    const beforeArchive = trace ? [...request.messages] : undefined
    const archived = observations.archiveWrites(
      request.messages,
      measurement.estimatedInputTokens - budget,
      {
        onArchivedMessageIndex: (index) => retroactivelyMutatedIndices.add(index)
      }
    )
    if (archived) {
      if (trace && beforeArchive) {
        recordArchivedWriteDiffs(beforeArchive, request.messages, trace, undefined, false)
      }
      archivedTracker.count += archived
      const nextArchived = { count: 0 }
      // Clear tool-result traces before re-projecting from original history so reclaimed
      // headroom never leaves stale sawtooth transforms or double-counts snips/folds.
      trace?.clearToolResultTraces(request.messages)
      // Spend the reclaimed room on recent evidence again. Only the projection changes.
      request.messages = projectToolHistory(
        request.messages.map((message, i) => (message.role === 'tool' ? history[i] : message)),
        toolContext,
        idleTtlExpired,
        occurrences,
        retroactivelyMutatedIndices,
        batchInfo,
        stepIndex,
        undefined,
        activeFolds,
        nextArchived,
        trace
      )
      measurement = estimatePreparedContextTokens(
        request.messages,
        request.tools,
        calibrationOptions
      )
      archivedTracker.count = Math.max(archivedTracker.count, nextArchived.count)
      if (measurement.estimatedInputTokens > budget) {
        fitObservations(
          request.messages,
          measurement,
          budget,
          history,
          observations,
          occurrences,
          retroactivelyMutatedIndices,
          batchInfo,
          stepIndex,
          trace
        )
      }
    }
  }
  measurement.applicationInputBudgetTokens = budget
  return measurement
}

function finalizeHistory(
  history: readonly ChatProviderMessage[],
  projected: ChatProviderMessage[],
  retroactivelyMutatedIndices: ReadonlySet<number>,
  observations?: TurnObservations,
  trace?: ProjectionTraceCollector
): number {
  let shortened = 0
  let mutated = false
  for (let index = 0; index < projected.length; index++) {
    const message = projected[index]
    const original = history[index]
    if (retroactivelyMutatedIndices.has(index)) mutated = true
    if (message.role === 'tool' && original.role === 'tool') {
      for (const [partIndex, part] of message.parts.entries()) {
        if (part !== original.parts[partIndex]) shortened++
      }
    }
    // Only strip a Responses anchor when earlier history was retroactively shrunk, snipped,
    // folded, or archived after the anchor existed. Deterministic ingest capping, duplicate
    // collapse, and already-latched projections stay identical across subsequent steps.
    if (
      message.role === 'assistant' &&
      message.replay?.provider === 'openai-responses' &&
      (mutated || observations?.isResponseIdInvalidated(message.replay.responseId))
    ) {
      observations?.invalidateResponseId(message.replay.responseId)
      trace?.recordAnchorStripped(index)
      const { replay: _replay, ...explicit } = message
      projected[index] = explicit
    }
  }
  return shortened
}

/** Keep all summary evidence or refuse before dispatch; never silently accept a partial source. */
function renderSummarySource(
  messages: readonly SummarySourceMessage[],
  instructions: string,
  previousSummary?: string
): string {
  const fragments: string[] = []
  let bytes = Buffer.byteLength(instructions) + Buffer.byteLength(SUMMARY_TASK_ANCHOR) + 1
  const append = (fragment: string): void => {
    bytes += Buffer.byteLength(fragment)
    if (bytes > MAX_SUMMARY_INPUT_BYTES)
      throw new ProviderInputLimitExceeded(
        'The conversation summary input exceeds the 1 MiB application safety limit. The history is unchanged. Start a new conversation with the relevant details to continue.'
      )
    fragments.push(fragment)
  }
  if (previousSummary)
    append(
      `<previous-checkpoint>\n${JSON.stringify(previousSummary).replaceAll('<', '\\u003c')}\n</previous-checkpoint>\n`
    )
  append('<conversation>\n')
  let hasContent = false
  for (const message of messages) {
    const parts = message.parts.filter((part) => part.type !== 'reasoning')
    if (!parts.length) continue
    if (hasContent) append('\n')
    hasContent = true
    // JSON lines retain call IDs, roles and error flags without letting embedded
    // newlines or closing tags masquerade as transcript structure. Replay metadata
    // and private reasoning are deliberately outside the summarizer's evidence.
    const record = { role: message.role, parts }
    append(
      JSON.stringify(
        message.fragment ? { ...record, fragment: message.fragment } : record
      ).replaceAll('<', '\\u003c')
    )
  }
  append('\n</conversation>')
  return fragments.join('')
}

function prepareTextInput(input: TextInput | SummaryInput): ChatProviderStreamInput {
  input.signal.throwIfAborted()
  if (input.purpose === 'summary') {
    const text = renderSummarySource(input.history, input.instructions, input.previousSummary)
    return {
      messages: [
        { role: 'system', parts: [{ type: 'text', text: input.instructions }] },
        {
          role: 'user',
          parts: [
            { type: 'text', text },
            { type: 'text', text: SUMMARY_TASK_ANCHOR }
          ]
        }
      ],
      thinkingEffort: input.thinkingEffort ?? 'none',
      signal: input.signal
    }
  }
  return {
    messages: [
      { role: 'system', parts: [{ type: 'text', text: input.instructions }] },
      { role: 'user', parts: [{ type: 'text', text: input.text }] }
    ],
    thinkingEffort: input.thinkingEffort ?? 'none',
    signal: input.signal
  }
}

export type {
  EnforceBudgetInput,
  PreparedProviderInput,
  SummaryInput,
  SummaryRun,
  SummarySourceMessage,
  TextInput,
  TurnInput
}
export {
  MAX_SUMMARY_INPUT_BYTES,
  ProviderInputLimitExceeded,
  SUMMARY_TASK_ANCHOR,
  enforceBudgetAndArchive,
  finalizeHistory,
  prepareTextInput,
  renderSummarySource
}
