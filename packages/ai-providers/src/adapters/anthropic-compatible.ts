import * as z from 'zod'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderDependencies,
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderTool,
  JsonObject,
  JsonValue,
  ProviderFinishReason,
  ProviderMetadata,
  ProviderStreamPart,
  ProviderUsage,
  ThinkingSelection
} from '../provider/contracts'
import { providerFinish } from '../provider/contracts'
import { clampPromptCacheKey } from '../replay/identifiers'
import { safeParseJsonObject } from '../replay/transform-messages'
import { createReasoningChunkEmitter, type ReasoningChunkEmitter } from '../streaming/parts'
import { parseSse } from '../streaming/sse'
import { createTextChunkEmitter } from '../streaming/text-chunks'
import { createToolCallAssembler } from '../streaming/tool-calls'
import { getOptimisticThinkingCapabilities } from '../provider/thinking-preferences'
import {
  assertProviderResponse,
  ProviderError,
  providerApiError
} from '../transport/provider-error'
import { applyExtraBody, mergeHeaderRecords } from '../transport/request-context'
import {
  createRequestNegotiator,
  type OptionalRequestFeature,
  type RequestVariant
} from '../transport/request-negotiator'
import { createAnthropicHeaders } from './anthropic-auth'

type AnthropicConfiguration = Extract<
  ChatProviderConfiguration,
  { provider: 'anthropic-compatible' }
>
type AnthropicEffort = 'low' | 'medium' | 'high' | 'max'
type AnthropicCacheControl = { type: 'ephemeral'; ttl?: '1h' }
type AnthropicSystemBlock = {
  type: 'text'
  text: string
  cache_control?: AnthropicCacheControl
}
type AnthropicTool = {
  name: string
  description: string
  input_schema: ChatProviderTool['inputSchema']
  cache_control?: AnthropicCacheControl
}
type AnthropicContentBlock =
  | { type: 'text'; text: string; cache_control?: AnthropicCacheControl }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: JsonObject }
  | {
      type: 'tool_result'
      tool_use_id: string
      content: string
      is_error: boolean
      cache_control?: AnthropicCacheControl
    }
type AnthropicMessage = {
  role: 'assistant' | 'user'
  content: AnthropicContentBlock[]
}
type AnthropicRequest = {
  model: string
  max_tokens: number
  messages: AnthropicMessage[]
  stream: true
  system?: string | AnthropicSystemBlock[]
  temperature?: number
  top_p?: number
  top_k?: number
  stop_sequences?: string[]
  thinking?:
    | { type: 'adaptive' }
    | { type: 'disabled' }
    | { type: 'enabled'; budget_tokens: number }
  output_config?: { effort: AnthropicEffort }
  tool_choice?: { type: 'auto' | 'none' }
  tools?: AnthropicTool[]
}
// 8192 is a conservative fallback, not a universal model limit. Callers can
// provide maxTokens when their endpoint/model has a different output ceiling.
const DEFAULT_MAX_TOKENS = 8192
// Anthropic requires an enabled thinking budget to be at least 1024 and below max_tokens.
const MIN_THINKING_BUDGET = 1024
// A thinking budget and max_tokens share one output allowance. Reserving this
// capacity prevents maximum thinking from consuming the entire user-visible answer.
const RESERVED_ANSWER_TOKENS = 1024
const thinkingBudgetRatios = new Map<ThinkingSelection, number>([
  ['minimal', 0.125],
  ['low', 0.25],
  ['medium', 0.5],
  ['high', 0.75],
  ['xhigh', 0.875],
  ['max', 1]
])
const UsageSchema = z.object({
  input_tokens: z.number().nonnegative().optional(),
  output_tokens: z.number().nonnegative().optional(),
  cache_read_input_tokens: z.number().nonnegative().optional(),
  cache_creation_input_tokens: z.number().nonnegative().optional()
})
const EventSchema = z.object({
  index: z.number().int().optional(),
  message: z.object({ usage: UsageSchema.optional() }).optional(),
  content_block: z
    .object({
      type: z.enum(['text', 'thinking', 'redacted_thinking', 'tool_use']),
      id: z.string().optional(),
      name: z.string().optional(),
      input: z.json().optional(),
      text: z.string().optional(),
      thinking: z.string().optional(),
      data: z.string().optional()
    })
    .optional(),
  delta: z
    .object({
      type: z.string().optional(),
      text: z.string().optional(),
      thinking: z.string().optional(),
      signature: z.string().optional(),
      partial_json: z.string().optional(),
      stop_reason: z.string().optional()
    })
    .optional(),
  usage: UsageSchema.optional(),
  error: z
    .object({
      message: z.string().optional(),
      type: z.string().optional(),
      code: z
        .union([z.string(), z.number().transform((value) => String(value))])
        .nullable()
        .optional()
    })
    .optional()
})
const SignatureSchema = z.object({ signature: z.string() })
const RedactedDataSchema = z.object({ redactedData: z.string() })

function getThinkingBudget(selection: ThinkingSelection, maxTokens: number): number | undefined {
  const ratio = thinkingBudgetRatios.get(selection)
  const maxBudget = maxTokens - RESERVED_ANSWER_TOKENS
  if (!ratio || maxBudget < MIN_THINKING_BUDGET) return undefined

  // Preference levels are ratios here because Anthropic controls thinking by
  // token budget, rather than accepting the effort enum used by other protocols.
  return Math.min(maxBudget, Math.max(MIN_THINKING_BUDGET, Math.floor(maxTokens * ratio)))
}

function toAdaptiveEffort(selection: ThinkingSelection): AnthropicEffort | undefined {
  if (selection === 'minimal' || selection === 'low') return 'low'
  if (selection === 'medium') return 'medium'
  if (selection === 'high') return 'high'
  if (selection === 'xhigh' || selection === 'max') return 'max'
  return undefined
}

function toCacheControl(
  cacheRetention: CacheRetention | undefined,
  allowTtl: boolean
): AnthropicCacheControl | undefined {
  if (!cacheRetention || cacheRetention === 'none') return undefined
  return cacheRetention === 'long' && allowTtl
    ? { type: 'ephemeral', ttl: '1h' }
    : { type: 'ephemeral' }
}

function getSignature(part: ChatProviderReasoningPart): string | undefined {
  return (
    SignatureSchema.safeParse(part.providerMetadata?.anthropic).data?.signature ?? part.signature
  )
}

function getRedactedData(part: ChatProviderReasoningPart): string | undefined {
  const fromMetadata = RedactedDataSchema.safeParse(part.providerMetadata?.anthropic).data
    ?.redactedData
  if (fromMetadata) return fromMetadata
  if (part.redacted) return part.signature || part.text || undefined
  return undefined
}

function toNonToolMessage(
  message: Exclude<ChatProviderMessage, { role: 'tool' }>
): AnthropicMessage | null {
  const content: AnthropicContentBlock[] = []
  for (const part of message.parts) {
    if (part.type === 'text') {
      content.push({ type: 'text', text: part.text })
      continue
    }
    if (part.type === 'reasoning') {
      const redactedData = getRedactedData(part)
      if (redactedData) {
        content.push({ type: 'redacted_thinking', data: redactedData })
        continue
      }
      const signature = getSignature(part)
      if (signature) content.push({ type: 'thinking', thinking: part.text, signature })
      continue
    }
    if (message.role === 'assistant' && part.type === 'tool-call') {
      content.push({
        type: 'tool_use',
        id: part.toolCallId,
        name: part.toolName,
        input: safeParseJsonObject(part.argumentsJson)
      })
    }
  }
  return content.length
    ? { role: message.role === 'assistant' ? 'assistant' : 'user', content }
    : null
}

interface AnthropicWireTurn {
  readonly message: AnthropicMessage
  readonly sourceIndices: number[]
  readonly blockSourceIndices: number[]
}

interface AnthropicWireFramingPlan {
  readonly hasSystem: boolean
  readonly hasTools: boolean
  readonly cacheBreakpointSourceIndices?: readonly number[]
  readonly mergedUserSourceRuns: ReadonlyArray<readonly number[]>
}

function extractAnthropicSystemText(messages: readonly ChatProviderMessage[]): string {
  return messages
    .filter((message) => message.role === 'system')
    .flatMap((message) =>
      message.parts.filter((part) => part.type === 'text').map((part) => part.text)
    )
    .join('\n')
}

function buildAnthropicWireTurns(messages: readonly ChatProviderMessage[]): AnthropicWireTurn[] {
  const result: AnthropicWireTurn[] = []
  // Merge consecutive user-role Anthropic messages (including tool_result turns
  // followed by steering/reminder user text) so strict Bedrock/Vertex gateways
  // never reject adjacent user turns and rolling cache breakpoints anchor distinct turns.
  const pushTurn = (next: AnthropicMessage, sourceIndex: number): void => {
    const blockIndices = next.content.map(() => sourceIndex)
    const previous = result.at(-1)
    if (next.role === 'user' && previous?.message.role === 'user') {
      previous.message.content.push(...next.content)
      previous.sourceIndices.push(sourceIndex)
      previous.blockSourceIndices.push(...blockIndices)
      return
    }
    result.push({
      message: next,
      sourceIndices: [sourceIndex],
      blockSourceIndices: blockIndices
    })
  }

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'system') continue
    if (message.role === 'tool') {
      const content: AnthropicContentBlock[] = []
      for (const part of message.parts) {
        if (part.type === 'tool-result') {
          content.push({
            type: 'tool_result',
            tool_use_id: part.toolCallId,
            content: part.output,
            is_error: part.isError
          })
        }
      }
      if (content.length > 0) pushTurn({ role: 'user', content }, index)
      continue
    }
    const converted = toNonToolMessage(message)
    if (converted) pushTurn(converted, index)
  }
  return result
}

function toMessages(messages: readonly ChatProviderMessage[]): AnthropicMessage[] {
  return buildAnthropicWireTurns(messages).map((turn) => turn.message)
}

function applyCacheControlToTools(
  tools: readonly AnthropicTool[],
  cacheControl: AnthropicCacheControl
): AnthropicTool[] {
  return tools.map((tool, index) =>
    index === tools.length - 1 ? { ...tool, cache_control: cacheControl } : tool
  )
}

function findLastCacheableBlockIndex(content: readonly AnthropicContentBlock[]): number {
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const block = content[index]
    if (block && (block.type === 'text' || block.type === 'tool_result')) return index
  }
  return -1
}

function selectCacheControlTargets(messages: readonly AnthropicMessage[]): Map<number, number> {
  // Mark up to two eligible user turns (latest and previous) so total request
  // breakpoints stay <= 4 (tools[last] + system + <= 2 user messages) while
  // pinning the previous step's prefix explicitly across multi-tool batches.
  const targetBlocksByMessageIndex = new Map<number, number>()
  for (
    let index = messages.length - 1;
    index >= 0 && targetBlocksByMessageIndex.size < 2;
    index -= 1
  ) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    const blockIndex = findLastCacheableBlockIndex(message.content)
    if (blockIndex !== -1) targetBlocksByMessageIndex.set(index, blockIndex)
  }
  return targetBlocksByMessageIndex
}

function applyCacheControlToMessages(
  messages: readonly AnthropicMessage[],
  cacheControl: AnthropicCacheControl
): AnthropicMessage[] {
  const targetBlocksByMessageIndex = selectCacheControlTargets(messages)
  if (targetBlocksByMessageIndex.size === 0) return [...messages]

  return messages.map((message, messageIndex) => {
    const targetBlockIndex = targetBlocksByMessageIndex.get(messageIndex)
    if (targetBlockIndex === undefined) return message
    return {
      ...message,
      content: message.content.map((block, blockIndex) => {
        if (blockIndex !== targetBlockIndex) return block
        if (block.type === 'text') return { ...block, cache_control: cacheControl }
        if (block.type === 'tool_result') return { ...block, cache_control: cacheControl }
        return block
      })
    }
  })
}

/**
 * Plans the exact Anthropic Messages wire framing — system/tool presence, merged
 * user/tool source runs, and cache-control breakpoint source message indices — using
 * the same turn-grouping and cacheability logic as the live wire serializer.
 */
function planAnthropicWireFraming(
  messages: readonly ChatProviderMessage[],
  tools: readonly ChatProviderTool[] | undefined,
  cacheRetention: CacheRetention | undefined
): AnthropicWireFramingPlan {
  const hasSystem = extractAnthropicSystemText(messages).length > 0
  const hasTools = Boolean(tools?.length)
  const wireTurns = buildAnthropicWireTurns(messages)
  const mergedUserSourceRuns = wireTurns
    .filter((turn) => turn.message.role === 'user' && turn.sourceIndices.length >= 2)
    .map((turn) => turn.sourceIndices)

  if (cacheRetention === undefined || cacheRetention === 'none') {
    return { hasSystem, hasTools, mergedUserSourceRuns }
  }

  const targets = selectCacheControlTargets(wireTurns.map((turn) => turn.message))
  const cacheBreakpointSourceIndices: number[] = []
  for (let turnIndex = 0; turnIndex < wireTurns.length; turnIndex += 1) {
    const blockIndex = targets.get(turnIndex)
    if (blockIndex === undefined) continue
    const turn = wireTurns[turnIndex]
    const sourceIndex =
      turn.blockSourceIndices[blockIndex] ?? turn.sourceIndices[turn.sourceIndices.length - 1]
    if (sourceIndex !== undefined) cacheBreakpointSourceIndices.push(sourceIndex)
  }

  return {
    hasSystem,
    hasTools,
    cacheBreakpointSourceIndices,
    mergedUserSourceRuns
  }
}

function mapStopReason(stopReason: string | undefined): ProviderFinishReason {
  if (stopReason === 'max_tokens') return 'length'
  if (stopReason === 'tool_use') return 'tool-calls'
  if (stopReason === 'refusal' || stopReason === 'sensitive') return 'content-filter'
  return 'stop'
}

function resolveExplicitThinkingBudget(
  explicitBudget: number,
  effectiveMaxTokens: number,
  hasExplicitMaxTokens: boolean
): { budgetTokens: number; maxTokens: number } | undefined {
  const requested = Math.max(MIN_THINKING_BUDGET, Math.floor(explicitBudget))
  if (!hasExplicitMaxTokens) {
    return {
      budgetTokens: requested,
      maxTokens: Math.max(effectiveMaxTokens, requested + RESERVED_ANSWER_TOKENS)
    }
  }
  if (effectiveMaxTokens <= MIN_THINKING_BUDGET) return undefined
  const reservedLimit = effectiveMaxTokens - RESERVED_ANSWER_TOKENS
  const ceiling = reservedLimit >= MIN_THINKING_BUDGET ? reservedLimit : effectiveMaxTokens - 1
  return {
    budgetTokens: Math.min(ceiling, requested),
    maxTokens: effectiveMaxTokens
  }
}

function createAnthropicCompatibleProvider(
  configuration: AnthropicConfiguration,
  dependencies: ChatProviderDependencies,
  chatUrl: string
): ChatProvider {
  const configuredMaxTokens = configuration.maxTokens ?? DEFAULT_MAX_TOKENS
  const negotiate = createRequestNegotiator({
    supportsFallbackAuth: Boolean(configuration.apiKey),
    // Anthropic-compatible gateways may front non-Claude models with adaptive
    // thinking. Probe once, then cache a 400/422 rejection as budget-only.
    supportsFallbackThinking: true
  })
  return {
    getProtocolCapabilities: () => ({
      thinkingMode: negotiate.usesFallbackThinking() ? 'budget' : 'adaptive',
      supportsStatefulContinuation: false,
      continuationRequiresOriginalToolCallIds: false
    }),
    resetNegotiation: () => negotiate.reset(),
    isAdaptiveThinking: () => !negotiate.usesFallbackThinking(),
    getModelCapabilities: async () => getOptimisticThinkingCapabilities(),
    stream: async ({
      cacheRetention,
      customHeaders,
      extraBody,
      maxTokens: inputMaxTokens,
      messages,
      sessionId,
      stopSequences,
      temperature,
      thinkingBudget,
      toolChoice,
      tools,
      topK,
      topP,
      thinkingEffort = 'none',
      signal = new AbortController().signal,
      onPerformanceMetrics
    }) => {
      const hasExplicitMaxTokens =
        inputMaxTokens !== undefined || configuration.maxTokens !== undefined
      const effectiveMaxTokens = inputMaxTokens ?? configuredMaxTokens
      const system = extractAnthropicSystemText(messages)
      const requestMessages = toMessages(messages)
      const baseTools: AnthropicTool[] | undefined = tools?.length
        ? tools.map((tool: ChatProviderTool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.inputSchema
          }))
        : undefined
      const wantsCacheControl = cacheRetention !== undefined && cacheRetention !== 'none'
      const wantsCacheControlTtl =
        cacheRetention === 'long' && !negotiate.isFeatureRejected('cacheControl')
      const sessionAffinityId =
        sessionId && cacheRetention !== 'none' ? clampPromptCacheKey(sessionId) : undefined
      const features: OptionalRequestFeature[] = []
      if (baseTools && toolChoice === 'none') features.push('toolChoiceNone')
      if (wantsCacheControlTtl) features.push('cacheControlTtl')
      if (wantsCacheControl) features.push('cacheControl')
      const negotiatedThinkingEffort =
        thinkingEffort !== undefined && thinkingEffort !== 'default' && thinkingEffort !== 'auto'
          ? thinkingEffort
          : null
      const fallbackAdaptiveEffort =
        thinkingBudget === undefined &&
        negotiatedThinkingEffort !== null &&
        negotiatedThinkingEffort !== 'none' &&
        toAdaptiveEffort(negotiatedThinkingEffort) === 'max'
          ? ('high' as const)
          : undefined
      const mergedHeaders = mergeHeaderRecords(configuration.headers, customHeaders)

      const buildRequest = (variant: RequestVariant): AnthropicRequest => {
        const allowCacheControl =
          wantsCacheControl && !variant.disabledFeatures?.has('cacheControl')
        const allowCacheControlTtl =
          wantsCacheControlTtl && !variant.disabledFeatures?.has('cacheControlTtl')
        const activeCacheControl = allowCacheControl
          ? toCacheControl(cacheRetention, allowCacheControlTtl)
          : undefined
        const body: AnthropicRequest = {
          model: configuration.modelId,
          max_tokens: effectiveMaxTokens,
          messages: activeCacheControl
            ? applyCacheControlToMessages(requestMessages, activeCacheControl)
            : requestMessages,
          stream: true
        }
        if (system) {
          body.system = activeCacheControl
            ? [{ type: 'text', text: system, cache_control: activeCacheControl }]
            : system
        }
        if (baseTools) {
          body.tools = activeCacheControl
            ? applyCacheControlToTools(baseTools, activeCacheControl)
            : baseTools
          if (toolChoice === 'auto') {
            body.tool_choice = { type: 'auto' }
          } else if (toolChoice === 'none' && !variant.disabledFeatures?.has('toolChoiceNone')) {
            body.tool_choice = { type: 'none' }
          }
        }
        const effectiveEffort = variant.thinkingEffortOverride ?? negotiatedThinkingEffort
        let thinkingEnabled = false
        if (variant.includeThinking && effectiveEffort !== null) {
          if (effectiveEffort === 'none') {
            body.thinking = { type: 'disabled' }
          } else if (negotiatedThinkingEffort === 'none') {
            // Mandatory-thinking bounded fallback from 'none' -> 'low':
            // try adaptive low first, then minimal 1024-token budget.
            if (!variant.useFallbackThinking) {
              body.thinking = { type: 'adaptive' }
              const effort = toAdaptiveEffort(effectiveEffort)
              if (effort) body.output_config = { effort }
              thinkingEnabled = true
            } else if (effectiveMaxTokens > MIN_THINKING_BUDGET) {
              body.thinking = { type: 'enabled', budget_tokens: MIN_THINKING_BUDGET }
              thinkingEnabled = true
            }
          } else if (thinkingBudget !== undefined) {
            const resolved = resolveExplicitThinkingBudget(
              thinkingBudget,
              effectiveMaxTokens,
              hasExplicitMaxTokens
            )
            if (resolved) {
              body.max_tokens = resolved.maxTokens
              body.thinking = { type: 'enabled', budget_tokens: resolved.budgetTokens }
              thinkingEnabled = true
            }
          } else if (!variant.useFallbackThinking) {
            body.thinking = { type: 'adaptive' }
            const effort = toAdaptiveEffort(effectiveEffort)
            if (effort) body.output_config = { effort }
            thinkingEnabled = true
          } else {
            const budgetTokens = getThinkingBudget(effectiveEffort, effectiveMaxTokens)
            if (budgetTokens) {
              body.thinking = { type: 'enabled', budget_tokens: budgetTokens }
              thinkingEnabled = true
            }
          }
        }
        // Anthropic rejects explicit temperature/top_p/top_k when thinking is enabled,
        // and rejects sending both temperature and top_p together on newer models.
        if (!thinkingEnabled) {
          if (temperature !== undefined) {
            body.temperature = temperature
          } else if (topP !== undefined) {
            body.top_p = topP
          }
          if (topK !== undefined) body.top_k = topK
        }
        if (stopSequences?.length) body.stop_sequences = [...stopSequences]
        return body
      }

      const response = await negotiate({
        signal,
        thinkingEffort: negotiatedThinkingEffort,
        fallbackAdaptiveEffort,
        features,
        attempt: (variant) => {
          const body = buildRequest(variant)
          const headers = createAnthropicHeaders(
            configuration.apiKey,
            mergedHeaders,
            variant.useFallbackAuth ? 'bearer' : 'api-key'
          )
          headers.set('content-type', 'application/json')
          if (sessionAffinityId && !headers.has('x-session-id'))
            headers.set('x-session-id', sessionAffinityId)
          return dependencies.fetch(chatUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(applyExtraBody(body, extraBody)),
            signal
          })
        }
      })
      await assertProviderResponse(response, signal)
      const stream = response.body!
      return (async function* (): AsyncIterable<ProviderStreamPart> {
        // Anthropic reasoning blocks interleave with text by content-block index,
        // so each block owns a reasoning emitter and text never closes them; only
        // the tool-call lifecycle is shared with the other linear protocols.
        const text = createTextChunkEmitter(dependencies.createId)
        const assembler = createToolCallAssembler(
          'The Anthropic-compatible provider returned invalid tool arguments.'
        )
        const reasoning = new Map<number, ReasoningChunkEmitter>()
        const redactedReasoning = new Map<number, { id: string; metadata: ProviderMetadata }>()
        const signatures = new Map<number, string>()
        const toolUses = new Map<
          number,
          { id?: string; name?: string; argumentsJson: string; initialInput?: JsonValue }
        >()
        const getReasoningEmitter = (index: number): ReasoningChunkEmitter => {
          const existing = reasoning.get(index)
          if (existing) return existing
          const created = createReasoningChunkEmitter(dependencies.createId)
          reasoning.set(index, created)
          return created
        }

        let inputTokens: number | undefined
        let outputTokens: number | undefined
        let cachedInputTokens: number | undefined
        let cacheWriteTokens: number | undefined
        const recordUsage = (raw: z.infer<typeof UsageSchema> | undefined): void => {
          if (!raw) return
          if (raw.input_tokens !== undefined) inputTokens = raw.input_tokens
          if (raw.output_tokens !== undefined) {
            outputTokens = raw.output_tokens
            onPerformanceMetrics?.({ outputTokens: raw.output_tokens })
          }
          if (raw.cache_read_input_tokens !== undefined)
            cachedInputTokens = raw.cache_read_input_tokens
          if (raw.cache_creation_input_tokens !== undefined)
            cacheWriteTokens = raw.cache_creation_input_tokens
        }

        let stopReason: string | undefined
        let completed = false
        for await (const event of parseSse(stream)) {
          if (event.data === '[DONE]') {
            if (toolUses.size > 0) throw new ProviderError('incomplete_stream')
            break
          }
          let parsedJson: unknown
          try {
            parsedJson = JSON.parse(event.data)
          } catch {
            throw new ProviderError('provider')
          }
          const parsed = EventSchema.safeParse(parsedJson)
          if (!parsed.success) throw new ProviderError('provider')
          if (parsed.data.error) throw providerApiError(parsed.data.error)
          recordUsage(parsed.data.message?.usage)
          recordUsage(parsed.data.usage)
          if (event.event === 'message_delta') stopReason = parsed.data.delta?.stop_reason
          const index = parsed.data.index ?? 0
          if (
            event.event === 'content_block_start' &&
            parsed.data.content_block?.type === 'thinking'
          ) {
            const emitter = getReasoningEmitter(index)
            if (parsed.data.content_block.thinking)
              yield* emitter.emitDelta(parsed.data.content_block.thinking)
          }
          if (
            event.event === 'content_block_start' &&
            parsed.data.content_block?.type === 'redacted_thinking' &&
            parsed.data.content_block.data !== undefined
          ) {
            const id = dependencies.createId()
            const metadata: ProviderMetadata = {
              anthropic: { redactedData: parsed.data.content_block.data, redacted: true }
            }
            redactedReasoning.set(index, { id, metadata })
            yield { type: 'reasoning-start', id, providerMetadata: metadata }
          }
          if (
            event.event === 'content_block_delta' &&
            parsed.data.delta?.type === 'thinking_delta' &&
            parsed.data.delta.thinking
          )
            yield* getReasoningEmitter(index).emitDelta(parsed.data.delta.thinking)
          if (
            event.event === 'content_block_delta' &&
            parsed.data.delta?.type === 'signature_delta' &&
            parsed.data.delta.signature
          )
            signatures.set(index, (signatures.get(index) ?? '') + parsed.data.delta.signature)
          if (
            event.event === 'content_block_delta' &&
            parsed.data.delta?.type === 'text_delta' &&
            parsed.data.delta.text
          )
            yield* text.emitDelta(parsed.data.delta.text)
          if (
            event.event === 'content_block_start' &&
            parsed.data.content_block?.type === 'tool_use'
          ) {
            const toolUse = {
              id: parsed.data.content_block.id,
              name: parsed.data.content_block.name,
              argumentsJson: '',
              initialInput: parsed.data.content_block.input
            }
            toolUses.set(index, toolUse)
            if (toolUse.id && toolUse.name) yield* assembler.start(toolUse.id, toolUse.name)
          }
          if (
            event.event === 'content_block_delta' &&
            parsed.data.delta?.type === 'input_json_delta'
          ) {
            const tool = toolUses.get(index)
            const delta = parsed.data.delta.partial_json ?? ''
            if (tool) {
              tool.argumentsJson += delta
              if (tool.id && delta) yield* assembler.delta(tool.id, delta)
            }
          }
          if (event.event === 'content_block_stop') {
            const redacted = redactedReasoning.get(index)
            if (redacted) {
              redactedReasoning.delete(index)
              yield {
                type: 'reasoning-end',
                id: redacted.id,
                providerMetadata: redacted.metadata
              }
            }
            const signature = signatures.get(index)
            yield* reasoning
              .get(index)
              ?.finish(
                signature ? ({ anthropic: { signature } } satisfies ProviderMetadata) : undefined
              ) ?? []
            const tool = toolUses.get(index)
            if (tool) {
              if (!tool.id || !tool.name) throw new ProviderError('incomplete_stream')
              if (!tool.argumentsJson && tool.initialInput === undefined)
                throw new ProviderError('incomplete_stream')
              const argumentsJson = tool.argumentsJson || JSON.stringify(tool.initialInput)
              yield* assembler.start(tool.id, tool.name)
              yield* assembler.completeJson(tool.id, tool.name, argumentsJson)
              toolUses.delete(index)
            }
          }
          if (event.event === 'error') throw providerApiError(parsed.data.error)
          if (event.event === 'message_stop') {
            completed = true
            if (toolUses.size > 0) throw new ProviderError('incomplete_stream')
            break
          }
        }
        if (toolUses.size > 0) throw new ProviderError('incomplete_stream')
        if (!completed) throw new ProviderError('incomplete_stream')
        for (const redacted of redactedReasoning.values()) {
          yield {
            type: 'reasoning-end',
            id: redacted.id,
            providerMetadata: redacted.metadata
          }
        }
        for (const [index, emitter] of reasoning)
          yield* emitter.finish(
            signatures.has(index) ? { anthropic: { signature: signatures.get(index) } } : undefined
          )
        yield* text.finish()

        const finish = providerFinish({ reason: mapStopReason(stopReason) })
        if (
          inputTokens !== undefined ||
          outputTokens !== undefined ||
          cachedInputTokens !== undefined ||
          cacheWriteTokens !== undefined
        ) {
          const usage: ProviderUsage = {}
          if (inputTokens !== undefined) usage.inputTokens = inputTokens
          if (outputTokens !== undefined) usage.outputTokens = outputTokens
          if (cachedInputTokens !== undefined) usage.cachedInputTokens = cachedInputTokens
          if (cacheWriteTokens !== undefined) usage.cacheWriteTokens = cacheWriteTokens
          usage.totalTokens =
            (inputTokens ?? 0) +
            (cachedInputTokens ?? 0) +
            (cacheWriteTokens ?? 0) +
            (outputTokens ?? 0)
          finish.usage = usage
        }
        if (signatures.size > 0) {
          const reasoningSignatures: Record<string, string> = {}
          for (const [index, signature] of signatures)
            reasoningSignatures[String(index)] = signature
          finish.continuation = { provider: 'anthropic-compatible', reasoningSignatures }
        }
        // `max_tokens` is an incomplete response, not a successful finish.
        // The main-process runner consumes this signal and performs one bounded continuation.
        yield finish
      })()
    }
  }
}

export { createAnthropicCompatibleProvider, planAnthropicWireFraming }
export type { AnthropicWireFramingPlan }
