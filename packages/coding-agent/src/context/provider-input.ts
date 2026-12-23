import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ChatProviderTool,
  ChatProviderToolResultPart,
  ThinkingSelection
} from '@mico/ai-providers'
import type { ContextMeasurement } from '../contracts'
import { ResearchResultsSchema } from '../contracts/research'
import {
  addContextMeasurementBucket,
  estimatePreparedContextTokens,
  estimateTextTokens
} from './context-estimator'
import {
  HOT_OBSERVATION_MIN_BYTES,
  HOT_WINDOW_STEPS,
  LOCAL_OBSERVATIONS,
  pagePreview,
  searchPreview,
  type TurnObservations
} from './observations'
import { crushStructuredJsonObservation } from './smart-crusher'

const DEFAULT_TOOL_RESULT_HISTORY_BYTES = 64 * 1024
const INGEST_OBSERVATION_BYTES = 32 * 1024
const OLDER_OBSERVATION_PREVIEW_BYTES = 512
const MIN_OBSERVATION_PREVIEW_BYTES = 128
const SAWTOOTH_EVICTION_TARGET_RATIO = 0.75
const OBSERVATION_TOOLS = new Set([
  ...LOCAL_OBSERVATIONS,
  'ReadToolResult',
  'SearchSkills',
  'SearchMcpTools',
  'SearchMemory'
])
const TOOL_RESULT_TRUNCATION_MARKER = '\n\n[Tool output shortened for model context.]\n\n'
// Application resource ceiling, not a claim about any provider's context window.
const MAX_SUMMARY_INPUT_BYTES = 1024 * 1024

interface ToolContext {
  observations?: TurnObservations
  definitions: readonly ChatProviderTool[]
  historyBudgets: ReadonlyMap<string, number>
}

interface TurnInput {
  history: readonly ChatProviderMessage[]
  prepareMessages: (history: readonly ChatProviderMessage[]) => ChatProviderMessage[]
  toolContext?: ToolContext
  toolsAllowed?: boolean
  applicationInputBudgetTokens?: number | false
  idleTtlExpired?: boolean
  /** Monotonic model-request step index used for 2-turn hot-window observation aging. */
  stepIndex?: number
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

interface SummarySourceMessage {
  role: ChatProviderMessage['role']
  parts: readonly ChatProviderMessage['parts'][number][]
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
   * `fitObservations` eviction, or `archiveWrites` relative to pre-eviction projection.
   * Compaction triggers subtract this from stale `lastReportedInputTokens` watermarks.
   */
  reclaimedObservationTokens: number
}

class ProviderInputLimitExceeded extends Error {}

function computeToolPartOccurrences(
  history: readonly ChatProviderMessage[],
  observations?: TurnObservations
): ReadonlyMap<number, readonly number[]> {
  const occurrences = new Map<number, number[]>()
  if (!observations) return occurrences
  const counts = new Map<string, number>()
  for (let messageIndex = 0; messageIndex < history.length; messageIndex += 1) {
    const message = history[messageIndex]
    if (message.role !== 'tool') continue
    const perPart: number[] = []
    for (const part of message.parts) {
      const key = observations.identityKey(part)
      const count = counts.get(key) ?? 0
      counts.set(key, count + 1)
      perPart.push(count)
    }
    occurrences.set(messageIndex, perPart)
  }
  return occurrences
}

interface ToolBatchDistances {
  readonly distances: ReadonlyMap<number, number>
  readonly totalToolBatches: number
  readonly lastToolMessageIndex: number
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

function resolveObservationAgeSteps(
  result: ChatProviderToolResultPart,
  occurrence: number,
  batchDistance: number,
  observations?: TurnObservations,
  stepIndex?: number
): number {
  if (
    observations !== undefined &&
    stepIndex !== undefined &&
    Number.isFinite(stepIndex) &&
    stepIndex >= 0
  ) {
    const firstSeen = observations.recordFirstSeenStep(result, stepIndex, occurrence)
    return Math.max(Math.max(0, stepIndex - firstSeen), batchDistance)
  }
  return batchDistance
}

function renderToolResultAtBudget(
  result: ChatProviderToolResultPart,
  budget: number,
  handle?: string
): ChatProviderToolResultPart {
  const size = Buffer.byteLength(result.output)
  if (size <= budget) return result
  if (!result.isError) {
    const preview =
      result.toolName === 'ReadToolResult' ? pagePreview(result) : searchPreview(result)
    if (preview) return preview(budget)
  }
  if (result.toolName === 'DelegateResearch' && !result.isError) {
    const preview = researchPreview(result)?.(Math.floor(budget / 8))
    if (preview && Buffer.byteLength(preview.output) <= budget) return preview
  }
  return shortenToolResult(result, budget, handle)
}

/** Projects accepted values into one request; source lifetimes belong to the caller. */
function prepareTurnInput(input: TurnInput): PreparedProviderInput {
  input.signal.throwIfAborted()
  const history = input.prepareMessages(input.history)
  const observations = input.toolContext?.observations
  const occurrences = computeToolPartOccurrences(history, observations)
  const batchInfo = computeToolBatchDistances(history)
  const retroactivelyMutatedIndices = new Set<number>()
  const idleReclaimed = { tokens: 0 }
  const request: ChatProviderStreamInput = {
    messages: projectToolHistory(
      history,
      input.toolContext,
      input.idleTtlExpired,
      occurrences,
      retroactivelyMutatedIndices,
      batchInfo,
      input.stepIndex,
      idleReclaimed
    ),
    thinkingEffort: input.thinkingEffort,
    signal: input.signal
  }
  if (input.toolContext && input.toolsAllowed !== false)
    request.tools = input.toolContext.definitions
  let measurement = estimatePreparedContextTokens(request.messages, request.tools)
  const tokensAfterInitialProject = measurement.estimatedInputTokens
  const budget = input.applicationInputBudgetTokens
  if (budget) {
    if (measurement.estimatedInputTokens > budget)
      fitObservations(
        request.messages,
        measurement,
        budget,
        history,
        observations,
        occurrences,
        retroactivelyMutatedIndices,
        batchInfo,
        input.stepIndex
      )
    if (measurement.estimatedInputTokens > budget && observations) {
      const archived = observations.archiveWrites(
        request.messages,
        measurement.estimatedInputTokens - budget
      )
      if (archived) {
        // Spend the reclaimed room on recent evidence again. Only the projection changes.
        request.messages = projectToolHistory(
          request.messages.map((message, i) => (message.role === 'tool' ? history[i] : message)),
          input.toolContext,
          input.idleTtlExpired,
          occurrences,
          retroactivelyMutatedIndices,
          batchInfo,
          input.stepIndex
        )
        measurement = estimatePreparedContextTokens(request.messages, request.tools)
        measurement.archivedToolInputs = archived
        if (measurement.estimatedInputTokens > budget)
          fitObservations(
            request.messages,
            measurement,
            budget,
            history,
            observations,
            occurrences,
            retroactivelyMutatedIndices,
            batchInfo,
            input.stepIndex
          )
      }
    }
    measurement.applicationInputBudgetTokens = budget
  }
  const shortened = finalizeHistory(
    history,
    request.messages,
    retroactivelyMutatedIndices,
    observations
  )
  if (shortened) measurement.shortenedToolResults = shortened
  const reclaimedObservationTokens =
    idleReclaimed.tokens + Math.max(0, tokensAfterInitialProject - measurement.estimatedInputTokens)
  return { request, measurement, reclaimedObservationTokens }
}

function prepareTextInput(input: TextInput | SummaryInput): ChatProviderStreamInput {
  input.signal.throwIfAborted()
  const text =
    input.purpose === 'summary'
      ? renderSummarySource(input.history, input.instructions, input.previousSummary)
      : input.text
  return {
    messages: [
      { role: 'system', parts: [{ type: 'text', text: input.instructions }] },
      { role: 'user', parts: [{ type: 'text', text }] }
    ],
    thinkingEffort: input.thinkingEffort ?? 'none',
    signal: input.signal
  }
}

/**
 * Prefix-immutable tool history projection (NVlabs/SoL-Pi ObservationPack + KV-cache invariant):
 * - Observations are capped once at ingest (`INGEST_OBSERVATION_BYTES` = 32 KiB) and duplicates
 *   collapse forward-only so warm prompt-cache prefixes stay byte-identical across steps.
 * - On normal warm steps (`!idleTtlExpired`), older observations are NEVER rewritten in place,
 *   even after aging past `HOT_WINDOW_STEPS` (2), because rewriting an earlier prefix message
 *   would invalidate the provider KV cache unnecessarily.
 * - When `idleTtlExpired` fires, the cache is already cold: collapse observations with
 *   `ageSteps >= HOT_WINDOW_STEPS` down to `OLDER_OBSERVATION_PREVIEW_BYTES` (512 B) while
 *   keeping the 2-turn hot window (`ageSteps < 2`) intact (falling back to `!isNewestBatch`
 *   only for legacy 2-batch histories when `stepIndex` is omitted).
 */
function projectToolHistory(
  history: readonly ChatProviderMessage[],
  toolContext?: ToolContext,
  idleTtlExpired = false,
  occurrences: ReadonlyMap<number, readonly number[]> = new Map(),
  retroactivelyMutatedIndices?: Set<number>,
  batchInfo = computeToolBatchDistances(history),
  stepIndex?: number,
  idleReclaimed?: { tokens: number }
): ChatProviderMessage[] {
  const projected = [...history]
  const seen = new Set<string>()
  const { distances, totalToolBatches, lastToolMessageIndex } = batchInfo
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index]
    if (message.role !== 'tool') continue
    const isNewestBatch = index === lastToolMessageIndex
    const batchDistance = distances.get(index) ?? 0
    const partOccurrences = occurrences.get(index)
    const parts = message.parts.map((result, partIndex) => {
      const occurrence = partOccurrences?.[partIndex] ?? 0
      const limit =
        toolContext?.historyBudgets.get(result.toolName) ?? DEFAULT_TOOL_RESULT_HISTORY_BYTES
      const size = Buffer.byteLength(result.output)
      let budget = limit
      const handle =
        size > OLDER_OBSERVATION_PREVIEW_BYTES
          ? toolContext?.observations?.index(result)
          : undefined
      if (!result.isError && OBSERVATION_TOOLS.has(result.toolName)) {
        const ingestCap = Math.min(limit, INGEST_OBSERVATION_BYTES)
        budget = ingestCap
        const ageSteps = resolveObservationAgeSteps(
          result,
          occurrence,
          batchDistance,
          toolContext?.observations,
          stepIndex
        )
        const latched = toolContext?.observations?.getLatchedBudget(result, occurrence)
        if (latched !== undefined) {
          budget = Math.min(budget, latched)
        }
        const allowLegacyTwoBatchSweep = stepIndex === undefined && totalToolBatches === 2
        if (handle && seen.has(handle)) {
          budget = Math.min(budget, MIN_OBSERVATION_PREVIEW_BYTES)
          // Latch collapsed duplicates so later TTL/sawtooth compaction of copy 1
          // can never cause copy 2 to re-inflate on subsequent steps.
          toolContext?.observations?.latchBudget(result, budget, occurrence, 'duplicate')
        } else if (
          idleTtlExpired &&
          !isNewestBatch &&
          (ageSteps >= HOT_WINDOW_STEPS || allowLegacyTwoBatchSweep) &&
          Math.min(size, budget) > OLDER_OBSERVATION_PREVIEW_BYTES
        ) {
          const preSweepBudget = budget
          budget = Math.min(budget, OLDER_OBSERVATION_PREVIEW_BYTES)
          toolContext?.observations?.latchBudget(result, budget, occurrence, 'eviction')
          retroactivelyMutatedIndices?.add(index)
          if (handle) seen.add(handle)
          const sweptPart = renderToolResultAtBudget(result, budget, handle)
          if (idleReclaimed !== undefined) {
            const preSweepPart = renderToolResultAtBudget(result, preSweepBudget, handle)
            const saved =
              estimateTextTokens(preSweepPart.output) - estimateTextTokens(sweptPart.output)
            if (saved > 0) idleReclaimed.tokens += saved
          }
          return sweptPart
        }
        if (handle) seen.add(handle)
      }
      if (result.toolName === 'DelegateResearch' && !result.isError) {
        const latched = toolContext?.observations?.getLatchedBudget(result, occurrence)
        if (latched !== undefined) {
          const preview = researchPreview(result)?.(latched)
          if (preview && Buffer.byteLength(preview.output) <= budget) return preview
        }
      }
      return renderToolResultAtBudget(result, budget, handle)
    })
    projected[index] = { ...message, parts }
  }
  return projected
}

/** Keep assignment names and failures intact, even when only a few lines of each report fit. */
function researchPreview(result: ChatProviderToolResultPart) {
  try {
    const tasks = ResearchResultsSchema.parse(JSON.parse(result.output))
    return (reportBytes: number): ChatProviderToolResultPart => ({
      ...result,
      output: JSON.stringify(
        tasks.map((task) => {
          if (task.status === 'failed' || Buffer.byteLength(task.report) <= reportBytes) return task
          return {
            ...task,
            report: shortenToolResult({ ...result, output: task.report }, reportBytes).output
          }
        })
      )
    })
  } catch {
    return undefined
  }
}

/**
 * Only the projected tool arrays are editable.
 * Phase 1 performs a sawtooth high-water batch sweep across older non-newest-batch
 * observations down to 75% of budget so one prefix rewrite buys headroom for many
 * subsequent cache-stable steps. To honor the 2-turn hot window (`HOT_WINDOW_STEPS = 2`),
 * Phase 1 sweeps cold (`ageSteps >= 2`) observations first and falls back to newer
 * non-newest batches (protecting 10–32 KiB hot-window observations last) only if the
 * request still exceeds the 75% target. Phase 2 runs an exact chronological binary-search
 * shrink across remaining observations if the request still exceeds budget.
 */
function fitObservations(
  projected: ChatProviderMessage[],
  measurement: ContextMeasurement,
  budget: number,
  history: readonly ChatProviderMessage[],
  observations?: TurnObservations,
  occurrences: ReadonlyMap<number, readonly number[]> = new Map(),
  retroactivelyMutatedIndices?: Set<number>,
  batchInfo = computeToolBatchDistances(projected),
  stepIndex?: number
): void {
  const { distances, lastToolMessageIndex } = batchInfo

  // Phase 1: prioritized sawtooth batch sweep over non-newest-batch observations.
  if (measurement.estimatedInputTokens > budget && lastToolMessageIndex > 0) {
    const sawtoothTarget = Math.floor(budget * SAWTOOTH_EVICTION_TARGET_RATIO)
    const sweepPass = (mode: 'cold' | 'hot_small' | 'hot_large'): void => {
      for (let messageIndex = 0; messageIndex < lastToolMessageIndex; messageIndex += 1) {
        if (measurement.estimatedInputTokens <= sawtoothTarget) break
        const message = projected[messageIndex]
        if (message.role !== 'tool') continue
        const batchDistance = distances.get(messageIndex) ?? 0
        const partOccurrences = occurrences.get(messageIndex)
        for (const [index, result] of message.parts.entries()) {
          if (measurement.estimatedInputTokens <= sawtoothTarget) break
          if (result.isError || !OBSERVATION_TOOLS.has(result.toolName)) continue
          if (Buffer.byteLength(result.output) <= OLDER_OBSERVATION_PREVIEW_BYTES) continue
          const occurrence = partOccurrences?.[index] ?? 0
          const original = history[messageIndex].parts[index]
          const sourcePart = original.type === 'tool-result' ? original : result
          const ageSteps = resolveObservationAgeSteps(
            sourcePart,
            occurrence,
            batchDistance,
            observations,
            stepIndex
          )
          const projectedBytes = Buffer.byteLength(result.output)
          const isHotWindow = ageSteps < HOT_WINDOW_STEPS
          const isLargeHotObservation =
            isHotWindow &&
            projectedBytes > HOT_OBSERVATION_MIN_BYTES &&
            projectedBytes <= INGEST_OBSERVATION_BYTES
          if (mode === 'cold' && isHotWindow) continue
          if (mode === 'hot_small' && (!isHotWindow || isLargeHotObservation)) continue
          if (mode === 'hot_large' && !isLargeHotObservation) continue

          const handle = original.type === 'tool-result' ? observations?.index(original) : undefined
          const page =
            result.toolName === 'ReadToolResult' ? pagePreview(result) : searchPreview(result)
          const preview = page
            ? page(OLDER_OBSERVATION_PREVIEW_BYTES)
            : shortenToolResult(sourcePart, OLDER_OBSERVATION_PREVIEW_BYTES, handle)
          const current = estimateTextTokens(result.output)
          const cost = estimateTextTokens(preview.output)
          if (cost >= current) continue
          if (original.type === 'tool-result') {
            observations?.latchBudget(
              original,
              OLDER_OBSERVATION_PREVIEW_BYTES,
              occurrence,
              'eviction'
            )
          }
          retroactivelyMutatedIndices?.add(messageIndex)
          message.parts[index] = preview
          addContextMeasurementBucket(measurement, 'toolObservations', cost - current)
        }
      }
    }

    sweepPass('cold')
    if (measurement.estimatedInputTokens > sawtoothTarget) sweepPass('hot_small')
    if (measurement.estimatedInputTokens > sawtoothTarget) sweepPass('hot_large')
  }

  if (measurement.estimatedInputTokens <= budget) return

  // Phase 2: exact budget fit across all remaining observations chronologically.
  for (const [messageIndex, message] of projected.entries()) {
    if (message.role !== 'tool') continue
    const partOccurrences = occurrences.get(messageIndex)
    for (const [index, result] of message.parts.entries()) {
      if (measurement.estimatedInputTokens <= budget) return
      if (result.isError) continue
      const original = history[messageIndex].parts[index]
      const sourcePart = original.type === 'tool-result' ? original : result
      const research =
        result.toolName === 'DelegateResearch' ? researchPreview(sourcePart) : undefined
      if (!research && !OBSERVATION_TOOLS.has(result.toolName)) continue
      const size = Buffer.byteLength(result.output)
      if (size <= MIN_OBSERVATION_PREVIEW_BYTES) continue
      const occurrence = partOccurrences?.[index] ?? 0
      const handle = original.type === 'tool-result' ? observations?.index(original) : undefined
      const page =
        result.toolName === 'ReadToolResult' ? pagePreview(result) : searchPreview(result)
      const previewAt =
        page ?? research ?? ((bytes: number) => shortenToolResult(sourcePart, bytes, handle))
      const current = estimateTextTokens(result.output)
      const target = current - (measurement.estimatedInputTokens - budget)
      let preview = previewAt(MIN_OBSERVATION_PREVIEW_BYTES)
      let cost = estimateTextTokens(preview.output)
      if (cost >= current) continue
      // Only the last affected observation needs a search. Retain as much of its
      // head and tail as possible without assuming a fixed byte-to-token ratio.
      const existingLatched =
        original.type === 'tool-result'
          ? observations?.getLatchedBudget(original, occurrence)
          : undefined
      let low = MIN_OBSERVATION_PREVIEW_BYTES
      let high = existingLatched !== undefined ? Math.min(size, existingLatched) : size
      while (cost < target && high - low > 1) {
        const middle = Math.floor((low + high) / 2)
        const candidate = previewAt(middle)
        const tokens = estimateTextTokens(candidate.output)
        if (tokens > target) high = middle
        else {
          low = middle
          preview = candidate
          cost = tokens
        }
      }
      if (
        original.type === 'tool-result' &&
        (OBSERVATION_TOOLS.has(result.toolName) || research !== undefined)
      ) {
        observations?.latchBudget(original, low, occurrence, 'eviction')
      }
      retroactivelyMutatedIndices?.add(messageIndex)
      message.parts[index] = preview
      addContextMeasurementBucket(measurement, 'toolObservations', cost - current)
    }
  }
}

function finalizeHistory(
  history: readonly ChatProviderMessage[],
  projected: ChatProviderMessage[],
  retroactivelyMutatedIndices: ReadonlySet<number>,
  observations?: TurnObservations
): number {
  let shortened = 0
  let mutated = false
  for (let index = 0; index < projected.length; index++) {
    const message = projected[index]
    const original = history[index]
    if (message.role === 'assistant' && message !== original) mutated = true
    if (message.role === 'tool' && original.role === 'tool') {
      for (const [partIndex, part] of message.parts.entries()) {
        if (part !== original.parts[partIndex]) shortened++
      }
      if (retroactivelyMutatedIndices.has(index)) mutated = true
    }
    // Only strip a Responses anchor when earlier history was retroactively shrunk or archived
    // after the anchor existed. Deterministic ingest capping and duplicate collapse happen
    // before the anchor is created and stay identical across subsequent steps.
    if (
      message.role === 'assistant' &&
      message.replay?.provider === 'openai-responses' &&
      (mutated || observations?.isResponseIdInvalidated(message.replay.responseId))
    ) {
      observations?.invalidateResponseId(message.replay.responseId)
      const { replay: _replay, ...explicit } = message
      projected[index] = explicit
    }
  }
  return shortened
}

function shortenToolResult(
  result: ChatProviderToolResultPart,
  budget: number,
  handle?: string
): ChatProviderToolResultPart {
  // Structured JSON observation outputs use SmartCrusher so object keys, high-entropy
  // identifiers, and array boundary samples survive without producing broken JSON.
  if (!result.isError && OBSERVATION_TOOLS.has(result.toolName)) {
    const crushed = crushStructuredJsonObservation(result.output, budget, handle)
    if (crushed !== null) {
      return { ...result, output: crushed }
    }
  }
  const marker = handle
    ? `\n\n[Tool output shortened. ReadToolResult handle=${handle}]\n\n`
    : TOOL_RESULT_TRUNCATION_MARKER
  const bytes = Buffer.from(result.output)
  const contentBytes = budget - Buffer.byteLength(marker)
  if (contentBytes <= 0)
    return { ...result, output: TOOL_RESULT_TRUNCATION_MARKER.slice(0, budget) }
  // Keep Bash output tail-biased so failing test assertions and error summaries survive shortening.
  const headRatio = result.toolName === 'Bash' ? 0.25 : 0.75
  const headBytes = Math.floor(contentBytes * headRatio)
  const tailBytes = contentBytes - headBytes
  let headEnd = headBytes
  while (headEnd > 0 && (bytes[headEnd] & 0xc0) === 0x80) headEnd -= 1
  let tailStart = bytes.byteLength - tailBytes
  while (tailStart < bytes.byteLength && (bytes[tailStart] & 0xc0) === 0x80) tailStart += 1
  return {
    ...result,
    output: `${bytes.subarray(0, headEnd).toString()}${marker}${bytes.subarray(tailStart).toString()}`
  }
}

/** Keep all summary evidence or refuse before dispatch; never silently accept a partial source. */
function renderSummarySource(
  messages: readonly SummarySourceMessage[],
  instructions: string,
  previousSummary?: string
): string {
  const fragments: string[] = []
  let bytes = Buffer.byteLength(instructions)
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

export {
  HOT_OBSERVATION_MIN_BYTES,
  HOT_WINDOW_STEPS,
  prepareTextInput,
  prepareTurnInput,
  ProviderInputLimitExceeded
}
export type { PreparedProviderInput, SummarySourceMessage, TurnInput }
