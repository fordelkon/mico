import type { JsonObject } from '@mico/protocol'
import * as z from 'zod'
import { safeParseJsonObject } from '../../contracts/json'
import type {
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderTool
} from '../../contracts/messages'
import type { CacheRetention } from '../../contracts/provider'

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

const SignatureSchema = z.object({ signature: z.string() })
const RedactedDataSchema = z.object({ redactedData: z.string() })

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

function toAnthropicMessages(messages: readonly ChatProviderMessage[]): AnthropicMessage[] {
  return buildAnthropicWireTurns(messages).map((turn) => turn.message)
}

function toAnthropicTools(
  tools: readonly ChatProviderTool[] | undefined
): AnthropicTool[] | undefined {
  return tools?.length
    ? tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema
      }))
    : undefined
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

export type { AnthropicMessage, AnthropicSystemBlock, AnthropicTool, AnthropicWireFramingPlan }
export {
  applyCacheControlToMessages,
  applyCacheControlToTools,
  extractAnthropicSystemText,
  planAnthropicWireFraming,
  toAnthropicMessages,
  toAnthropicTools,
  toCacheControl
}
