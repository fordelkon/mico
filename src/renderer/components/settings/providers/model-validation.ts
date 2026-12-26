import type {
  ModelCapabilities,
  ModelParameters,
  ModelPricing,
  ProviderConfiguration,
  ThinkingEffort
} from '@shared/data/schemas/provider'

import {
  isJsonRecord,
  isJsonString,
  type JsonValue,
  validateHttpHeaderName,
  type ValidationResult
} from './provider-validation'

const THINKING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
const MAX_EXTRA_BODY_BYTES = 8 * 1024
const extraBodyEncoder = new TextEncoder()

type SamplingPresetId = 'default' | 'precise' | 'balanced' | 'creative'

type SamplingPreset = {
  readonly id: SamplingPresetId
  readonly label: string
  readonly temperature?: number
  readonly topP?: number
}

const SAMPLING_PRESETS: readonly SamplingPreset[] = [
  { id: 'default', label: 'Default' },
  { id: 'precise', label: 'Precise / Coding', temperature: 0.2, topP: 0.9 },
  { id: 'balanced', label: 'Balanced', temperature: 0.7, topP: 0.95 },
  { id: 'creative', label: 'Creative', temperature: 1, topP: 0.98 }
]

/**
 * Snaps a requested reasoning level to the closest allowed effort in `THINKING_EFFORTS`.
 * On equal distance (for example `medium` with `['low', 'high']`), prefers the higher level.
 */
function snapReasoningEffort(
  requested: ThinkingEffort,
  allowed: readonly ThinkingEffort[]
): ThinkingEffort {
  const ordered = THINKING_EFFORTS.filter((level) => allowed.includes(level))
  if (ordered.length === 0) return 'medium'
  if (ordered.includes(requested)) return requested
  const requestedIndex = THINKING_EFFORTS.indexOf(requested)
  let best = ordered[0]
  let bestIndex = THINKING_EFFORTS.indexOf(best)
  let bestDistance = Math.abs(bestIndex - requestedIndex)
  for (let i = 1; i < ordered.length; i += 1) {
    const candidate = ordered[i]
    const candidateIndex = THINKING_EFFORTS.indexOf(candidate)
    const distance = Math.abs(candidateIndex - requestedIndex)
    if (distance < bestDistance || (distance === bestDistance && candidateIndex > bestIndex)) {
      best = candidate
      bestIndex = candidateIndex
      bestDistance = distance
    }
  }
  return best
}

function parseOptionalNumber(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : Number.NaN
}

function parseStopSequences(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const token of raw.split(/[\n,]+/)) {
    const cleaned = token.trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
  }
  return result
}

function sameLevelSelection(
  left: readonly ThinkingEffort[],
  right: readonly ThinkingEffort[]
): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function parseModelCustomHeadersJson(
  raw: string
):
  | { readonly ok: true; readonly value: Record<string, string> | undefined }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '{}') return { ok: true, value: undefined }
  let parsed: JsonValue
  try {
    // SAFETY: JSON.parse returns a valid JSON value or throws SyntaxError.
    parsed = JSON.parse(trimmed) as JsonValue
  } catch {
    return { ok: false, error: 'Custom headers must be valid JSON.' }
  }
  if (!isJsonRecord(parsed)) {
    return { ok: false, error: 'Custom headers must be a JSON object.' }
  }
  const entries = Object.entries(parsed)
  if (entries.length === 0) return { ok: true, value: undefined }
  if (entries.length > 16) {
    return { ok: false, error: 'Up to 16 custom headers are supported per model.' }
  }
  const seen = new Set<string>()
  const headers: Record<string, string> = {}
  for (const [key, value] of entries) {
    const keyCheck = validateHttpHeaderName(key)
    if (!keyCheck.ok) return { ok: false, error: keyCheck.error }
    const lower = keyCheck.data.toLowerCase()
    if (seen.has(lower)) return { ok: false, error: 'Duplicate custom header name.' }
    seen.add(lower)
    if (!isJsonString(value)) return { ok: false, error: 'Header values must be strings.' }
    if (value.length > 1024) {
      return { ok: false, error: 'Header values must be 1,024 characters or fewer.' }
    }
    if (/[\r\n]/.test(value)) {
      return { ok: false, error: 'Header values cannot contain line breaks.' }
    }
    headers[keyCheck.data] = value
  }
  return { ok: true, value: headers }
}

function parseModelExtraBodyJson(
  raw: string
):
  | { readonly ok: true; readonly value: ModelParameters['extraBody'] }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '{}') return { ok: true, value: undefined }
  let parsed: JsonValue
  try {
    // SAFETY: JSON.parse returns a valid JSON value or throws SyntaxError.
    parsed = JSON.parse(trimmed) as JsonValue
  } catch {
    return { ok: false, error: 'Extra request body must be valid JSON.' }
  }
  if (!isJsonRecord(parsed)) {
    return { ok: false, error: 'Extra request body must be a JSON object.' }
  }
  if (Object.keys(parsed).length === 0) return { ok: true, value: undefined }
  if (extraBodyEncoder.encode(JSON.stringify(parsed)).byteLength > MAX_EXTRA_BODY_BYTES) {
    return { ok: false, error: 'Extra request body must be 8 KiB or smaller.' }
  }
  return { ok: true, value: parsed }
}

function isValidTokenLimits(contextWindow: number, maxTokens: number | undefined): boolean {
  if (!Number.isInteger(contextWindow) || contextWindow < 2) return false
  if (maxTokens === undefined) return true
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) return false
  return maxTokens < contextWindow
}

function validateModelParameters(raw: ModelParameters): ValidationResult<ModelParameters> {
  if (
    raw.contextWindow !== undefined &&
    (!Number.isInteger(raw.contextWindow) || raw.contextWindow < 2)
  ) {
    return {
      ok: false,
      error: 'Context window must be an integer of at least 2.',
      field: 'contextWindow'
    }
  }
  if (raw.maxTokens !== undefined && (!Number.isInteger(raw.maxTokens) || raw.maxTokens <= 0)) {
    return { ok: false, error: 'Max output must be a positive integer.', field: 'maxTokens' }
  }
  if (
    raw.contextWindow !== undefined &&
    raw.maxTokens !== undefined &&
    raw.maxTokens >= raw.contextWindow
  ) {
    return {
      ok: false,
      error: 'Set max output below the context window to leave room for input.',
      field: 'maxTokens'
    }
  }
  if (
    raw.temperature !== undefined &&
    (!Number.isFinite(raw.temperature) || raw.temperature < 0 || raw.temperature > 2)
  ) {
    return { ok: false, error: 'Temperature must be between 0 and 2.', field: 'temperature' }
  }
  if (raw.topP !== undefined && (!Number.isFinite(raw.topP) || raw.topP < 0 || raw.topP > 1)) {
    return { ok: false, error: 'Top P must be between 0 and 1.', field: 'topP' }
  }
  if (raw.topK !== undefined && (!Number.isInteger(raw.topK) || raw.topK < 1 || raw.topK > 500)) {
    return { ok: false, error: 'Top K must be an integer between 1 and 500.', field: 'topK' }
  }
  if (
    raw.frequencyPenalty !== undefined &&
    (!Number.isFinite(raw.frequencyPenalty) ||
      raw.frequencyPenalty < -2 ||
      raw.frequencyPenalty > 2)
  ) {
    return {
      ok: false,
      error: 'Frequency penalty must be between -2 and 2.',
      field: 'frequencyPenalty'
    }
  }
  if (
    raw.presencePenalty !== undefined &&
    (!Number.isFinite(raw.presencePenalty) || raw.presencePenalty < -2 || raw.presencePenalty > 2)
  ) {
    return {
      ok: false,
      error: 'Presence penalty must be between -2 and 2.',
      field: 'presencePenalty'
    }
  }
  if (raw.stopSequences !== undefined) {
    if (raw.stopSequences.length > 8) {
      return { ok: false, error: 'Use at most 8 stop sequences.', field: 'stopSequences' }
    }
    if (raw.stopSequences.some((seq) => seq.length === 0 || seq.length > 256)) {
      return {
        ok: false,
        error: 'Each stop sequence must be 1 to 256 characters.',
        field: 'stopSequences'
      }
    }
  }
  if (raw.seed !== undefined && !Number.isInteger(raw.seed)) {
    return { ok: false, error: 'Seed must be an integer.', field: 'seed' }
  }
  if (
    raw.thinkingBudget !== undefined &&
    (!Number.isInteger(raw.thinkingBudget) ||
      raw.thinkingBudget < 1024 ||
      raw.thinkingBudget > 262_144)
  ) {
    return {
      ok: false,
      error: 'Thinking budget must be an integer between 1,024 and 262,144.',
      field: 'thinkingBudget'
    }
  }
  return { ok: true, data: raw }
}

function validateModelCapabilities(raw: ModelCapabilities): ValidationResult<ModelCapabilities> {
  if (raw.reasoningLevels !== undefined) {
    if (raw.reasoningLevels.length < 1 || raw.reasoningLevels.length > 4) {
      return { ok: false, error: 'Select between 1 and 4 reasoning levels.' }
    }
    if (new Set(raw.reasoningLevels).size !== raw.reasoningLevels.length) {
      return { ok: false, error: 'Duplicate reasoning level.' }
    }
  }
  return { ok: true, data: raw }
}

function validateModelPricing(raw: ModelPricing): ValidationResult<ModelPricing> {
  const values = [raw.inputPerMTok, raw.outputPerMTok, raw.cacheReadPerMTok, raw.cacheWritePerMTok]
  for (const value of values) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 100_000)) {
      return {
        ok: false,
        error: 'Pricing values must be between 0 and 100,000 USD per 1M tokens.'
      }
    }
  }
  return { ok: true, data: raw }
}

type BuiltModelPayload =
  | {
      readonly ok: true
      readonly parameters?: ModelParameters
      readonly capabilities?: ModelCapabilities
      readonly pricing?: ModelPricing
    }
  | {
      readonly ok: false
      readonly error: string
      readonly tab: 'parameters' | 'capabilities' | 'advanced'
    }

function buildValidatedModelPayload(input: {
  protocol: ProviderConfiguration['provider']
  maxTemperature: number
  supportsTopK: boolean
  supportsPenalties: boolean
  supportsMaxCompletionTokens: boolean
  context: string
  output: string
  temperature: string
  topP: string
  topK: string
  frequencyPenalty: string
  presencePenalty: string
  seed: string
  parsedStopSequences: readonly string[]
  useMaxCompletionTokens: boolean
  capVision?: boolean
  capToolCalling?: boolean
  capReasoning?: boolean
  reasoningLevels?: ThinkingEffort[]
  thinkingBudget: string
  priceInput: string
  priceOutput: string
  priceCacheRead: string
  priceCacheWrite: string
  headersValue?: Record<string, string>
  extraBodyValue?: ModelParameters['extraBody']
}): BuiltModelPayload {
  const rawParams: ModelParameters = {}
  const assignNum = (
    key:
      | 'contextWindow'
      | 'maxTokens'
      | 'temperature'
      | 'topP'
      | 'topK'
      | 'frequencyPenalty'
      | 'presencePenalty'
      | 'seed'
      | 'thinkingBudget',
    raw: string
  ): void => {
    const value = parseOptionalNumber(raw)
    if (value !== undefined) rawParams[key] = value
  }
  assignNum('contextWindow', input.context)
  assignNum('maxTokens', input.output)
  assignNum('temperature', input.temperature)
  assignNum('topP', input.topP)
  if (input.supportsTopK) assignNum('topK', input.topK)
  if (input.supportsPenalties) {
    assignNum('frequencyPenalty', input.frequencyPenalty)
    assignNum('presencePenalty', input.presencePenalty)
  }
  assignNum('seed', input.seed)
  if (input.parsedStopSequences.length > 0) rawParams.stopSequences = [...input.parsedStopSequences]
  if (input.supportsMaxCompletionTokens && input.useMaxCompletionTokens) {
    rawParams.useMaxCompletionTokens = true
  }
  if (input.capReasoning !== false) assignNum('thinkingBudget', input.thinkingBudget)
  if (input.headersValue) rawParams.customHeaders = input.headersValue
  if (input.extraBodyValue) rawParams.extraBody = input.extraBodyValue

  const paramResult = validateModelParameters(rawParams)
  if (!paramResult.ok) {
    const tab =
      paramResult.field === 'thinkingBudget'
        ? 'capabilities'
        : paramResult.field === 'customHeaders' || paramResult.field === 'extraBody'
          ? 'advanced'
          : 'parameters'
    return { ok: false, error: paramResult.error, tab }
  }
  if (
    paramResult.data.temperature !== undefined &&
    paramResult.data.temperature > input.maxTemperature
  ) {
    return {
      ok: false,
      error:
        input.protocol === 'anthropic-compatible'
          ? 'Anthropic-compatible models require temperature between 0 and 1.'
          : `Temperature must be between 0 and ${input.maxTemperature}.`,
      tab: 'parameters'
    }
  }

  const rawCaps: ModelCapabilities = {}
  if (input.capVision !== undefined) rawCaps.vision = input.capVision
  if (input.capToolCalling !== undefined) rawCaps.toolCalling = input.capToolCalling
  if (input.capReasoning !== undefined) rawCaps.reasoning = input.capReasoning
  if (input.capReasoning !== false && input.reasoningLevels?.length) {
    rawCaps.reasoningLevels = input.reasoningLevels
  }
  const capsResult = validateModelCapabilities(rawCaps)
  if (!capsResult.ok) {
    return { ok: false, error: capsResult.error, tab: 'capabilities' }
  }

  const rawPricing: ModelPricing = {}
  const assignPrice = (key: keyof ModelPricing, raw: string): void => {
    const value = parseOptionalNumber(raw)
    if (value !== undefined) rawPricing[key] = value
  }
  assignPrice('inputPerMTok', input.priceInput)
  assignPrice('outputPerMTok', input.priceOutput)
  assignPrice('cacheReadPerMTok', input.priceCacheRead)
  assignPrice('cacheWritePerMTok', input.priceCacheWrite)
  const pricingResult = validateModelPricing(rawPricing)
  if (!pricingResult.ok) {
    return { ok: false, error: pricingResult.error, tab: 'advanced' }
  }

  return {
    ok: true,
    parameters: Object.keys(paramResult.data).length ? paramResult.data : undefined,
    capabilities: Object.keys(capsResult.data).length ? capsResult.data : undefined,
    pricing: Object.keys(pricingResult.data).length ? pricingResult.data : undefined
  }
}

export {
  SAMPLING_PRESETS,
  THINKING_EFFORTS,
  buildValidatedModelPayload,
  isValidTokenLimits,
  parseModelCustomHeadersJson,
  parseModelExtraBodyJson,
  parseOptionalNumber,
  parseStopSequences,
  sameLevelSelection,
  snapReasoningEffort,
  type SamplingPreset,
  type SamplingPresetId
}
