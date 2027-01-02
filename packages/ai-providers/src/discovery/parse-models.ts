import { normalizeReasoningLevels, THINKING_EFFORTS, type ThinkingEffort } from '@mico/protocol'
import * as z from 'zod'
import type {
  DiscoveredModel,
  ModelCapabilitiesMetadata,
  ModelPricingMetadata
} from '../contracts/discovery'

type ModelCandidate = {
  modelId?: string
  displayName?: string
  contextWindow?: number
  maxTokens?: number
  capabilities?: ModelCapabilitiesMetadata
  pricing?: ModelPricingMetadata
}

const THINKING_EFFORT_SET: ReadonlySet<string> = new Set(THINKING_EFFORTS)

function isThinkingEffort(value: string): value is ThinkingEffort {
  return THINKING_EFFORT_SET.has(value)
}

const ModelStringSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1))
  .optional()
  .catch(undefined)

const PositiveIntSchema = z.number().int().positive().optional().catch(undefined)

const NumericValueSchema = z
  .union([
    z.number().finite(),
    z
      .string()
      .trim()
      .min(1)
      .transform((value) => Number(value))
      .pipe(z.number().finite())
  ])
  .optional()
  .catch(undefined)

function toPerMTok(rawPerToken: number | undefined): number | undefined {
  if (rawPerToken === undefined || rawPerToken < 0) return undefined
  const perMillion = Math.round(rawPerToken * 1_000_000 * 10_000) / 10_000
  return perMillion >= 0 && perMillion <= 100_000 ? perMillion : undefined
}

function toDirectPerMTok(raw: number | undefined): number | undefined {
  if (raw === undefined || raw < 0 || raw > 100_000) return undefined
  return Math.round(raw * 10_000) / 10_000
}

const OpenAIModelItemSchema = z.object({
  id: ModelStringSchema,
  display_name: ModelStringSchema,
  name: ModelStringSchema,
  context_length: PositiveIntSchema,
  context_window: PositiveIntSchema,
  max_model_len: PositiveIntSchema,
  max_completion_tokens: PositiveIntSchema,
  max_output_tokens: PositiveIntSchema,
  top_provider: z
    .object({
      context_length: PositiveIntSchema,
      max_completion_tokens: PositiveIntSchema
    })
    .nullable()
    .optional()
    .catch(undefined),
  architecture: z
    .object({
      modality: z.string().optional().catch(undefined),
      input_modalities: z.array(z.string()).optional().catch(undefined)
    })
    .nullable()
    .optional()
    .catch(undefined),
  supported_parameters: z.array(z.string()).optional().catch(undefined),
  supported_reasoning_levels: z.array(z.string()).optional().catch(undefined),
  reasoning_levels: z.array(z.string()).optional().catch(undefined),
  capabilities: z
    .object({
      vision: z.boolean().optional().catch(undefined),
      tool_calling: z.boolean().optional().catch(undefined),
      function_calling: z.boolean().optional().catch(undefined),
      reasoning: z.boolean().optional().catch(undefined),
      supported_reasoning_levels: z.array(z.string()).optional().catch(undefined),
      reasoning_levels: z.array(z.string()).optional().catch(undefined)
    })
    .nullable()
    .optional()
    .catch(undefined),
  pricing: z
    .object({
      prompt: NumericValueSchema,
      completion: NumericValueSchema,
      input_cache_read: NumericValueSchema,
      input_cache_write: NumericValueSchema,
      inputPerMTok: NumericValueSchema,
      outputPerMTok: NumericValueSchema,
      cacheReadPerMTok: NumericValueSchema,
      cacheWritePerMTok: NumericValueSchema
    })
    .nullable()
    .optional()
    .catch(undefined)
})

function parseReasoningLevels(raw: readonly string[] | undefined): ThinkingEffort[] | undefined {
  if (!raw?.length) return undefined
  const valid = raw.map((level) => level.trim().toLowerCase()).filter(isThinkingEffort)
  return normalizeReasoningLevels(valid)
}

function extractDiscoveredMetadata(item: z.infer<typeof OpenAIModelItemSchema>): ModelCandidate {
  const candidate: ModelCandidate = {
    modelId: item.id,
    displayName: item.display_name ?? item.name
  }

  const contextWindow =
    item.context_length ??
    item.context_window ??
    item.max_model_len ??
    item.top_provider?.context_length
  const maxTokens =
    item.top_provider?.max_completion_tokens ?? item.max_completion_tokens ?? item.max_output_tokens
  if (contextWindow !== undefined && contextWindow >= 2) candidate.contextWindow = contextWindow
  if (maxTokens !== undefined && (contextWindow === undefined || maxTokens < contextWindow)) {
    candidate.maxTokens = maxTokens
  }

  const caps: ModelCapabilitiesMetadata = {}
  const inputModalities = item.architecture?.input_modalities?.map((m) => m.toLowerCase()) ?? []
  const modalityText = item.architecture?.modality?.toLowerCase() ?? ''
  if (
    item.capabilities?.vision === true ||
    inputModalities.includes('image') ||
    modalityText.includes('image')
  ) {
    caps.vision = true
  }
  const params = new Set((item.supported_parameters ?? []).map((p) => p.toLowerCase()))
  if (
    item.capabilities?.tool_calling === true ||
    item.capabilities?.function_calling === true ||
    params.has('tools') ||
    params.has('functions')
  ) {
    caps.toolCalling = true
  }
  const reasoningLevels =
    parseReasoningLevels(item.supported_reasoning_levels) ??
    parseReasoningLevels(item.reasoning_levels) ??
    parseReasoningLevels(item.capabilities?.supported_reasoning_levels) ??
    parseReasoningLevels(item.capabilities?.reasoning_levels)
  if (
    item.capabilities?.reasoning === true ||
    params.has('reasoning') ||
    params.has('include_reasoning') ||
    params.has('reasoning_effort') ||
    (reasoningLevels !== undefined && item.capabilities?.reasoning !== false)
  ) {
    caps.reasoning = true
  }
  if (reasoningLevels && item.capabilities?.reasoning !== false) {
    caps.reasoningLevels = reasoningLevels
  }
  if (Object.keys(caps).length > 0) candidate.capabilities = caps

  if (item.pricing) {
    const pricing: ModelPricingMetadata = {}
    const input = toDirectPerMTok(item.pricing.inputPerMTok) ?? toPerMTok(item.pricing.prompt)
    const output = toDirectPerMTok(item.pricing.outputPerMTok) ?? toPerMTok(item.pricing.completion)
    const cacheRead =
      toDirectPerMTok(item.pricing.cacheReadPerMTok) ?? toPerMTok(item.pricing.input_cache_read)
    const cacheWrite =
      toDirectPerMTok(item.pricing.cacheWritePerMTok) ?? toPerMTok(item.pricing.input_cache_write)
    if (input !== undefined) pricing.inputPerMTok = input
    if (output !== undefined) pricing.outputPerMTok = output
    if (cacheRead !== undefined) pricing.cacheReadPerMTok = cacheRead
    if (cacheWrite !== undefined) pricing.cacheWritePerMTok = cacheWrite
    if (Object.keys(pricing).length > 0) candidate.pricing = pricing
  }

  return candidate
}

const OllamaModelsSchema = z
  .object({ models: z.array(z.object({ name: ModelStringSchema })).catch([]) })
  .transform(({ models }) => models.map(({ name }) => ({ modelId: name })))

const OpenAIModelsSchema = z
  .object({
    data: z.array(OpenAIModelItemSchema).catch([])
  })
  .transform(({ data }) => data.map(extractDiscoveredMetadata))

function createModelParser(schema: z.ZodType<ModelCandidate[]>) {
  return async (response: Response): Promise<ModelCandidate[]> => {
    const payload: unknown = await response.json()
    const parsed = schema.safeParse(payload)
    return parsed.success ? parsed.data : []
  }
}

const parseOpenAIModels = createModelParser(OpenAIModelsSchema)
const parseOllamaModels = createModelParser(OllamaModelsSchema)

function normalizeModels(candidates: ModelCandidate[]): DiscoveredModel[] {
  const seen = new Set<string>()
  return candidates.flatMap((candidate) => {
    const modelId = candidate.modelId?.trim()
    if (!modelId || seen.has(modelId)) return []
    seen.add(modelId)
    const displayName = candidate.displayName?.trim() || modelId
    const model: DiscoveredModel = { modelId, displayName }
    if (candidate.contextWindow !== undefined) model.contextWindow = candidate.contextWindow
    if (candidate.maxTokens !== undefined) model.maxTokens = candidate.maxTokens
    if (candidate.capabilities && Object.keys(candidate.capabilities).length > 0) {
      model.capabilities = candidate.capabilities
    }
    if (candidate.pricing && Object.keys(candidate.pricing).length > 0) {
      model.pricing = candidate.pricing
    }
    return [model]
  })
}

export type { ModelCandidate }
export { normalizeModels, parseOllamaModels, parseOpenAIModels }
