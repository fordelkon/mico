import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ChatProviderTool,
  ChatProviderToolResultPart,
  ThinkingSelection
} from '@mico/ai-providers'
import type { ContextMeasurement } from '../contracts'
import { estimatePreparedContextTokens } from './context-estimator'

const DEFAULT_TOOL_RESULT_HISTORY_BYTES = 64 * 1024
const RECENT_OBSERVATION_BYTES = 96 * 1024
const OLDER_OBSERVATION_PREVIEW_BYTES = 512
const OBSERVATION_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'Bash',
  'RunToolProgram',
  'SearchMemory'
])
const TOOL_RESULT_TRUNCATION_MARKER = '\n\n[Tool output shortened for model context.]\n\n'
// Application resource ceiling, not a claim about any provider's context window.
const MAX_SUMMARY_INPUT_BYTES = 1024 * 1024

interface ToolContext {
  definitions: readonly ChatProviderTool[]
  historyBudgets: ReadonlyMap<string, number>
}

interface TurnInput {
  history: readonly ChatProviderMessage[]
  prepareMessages: (history: readonly ChatProviderMessage[]) => ChatProviderMessage[]
  toolContext?: ToolContext
  thinkingEffort: ThinkingSelection
  signal: AbortSignal
}

interface TextInput {
  purpose: 'text'
  instructions: string
  text: string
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
  signal: AbortSignal
}

interface PreparedProviderInput {
  request: ChatProviderStreamInput
  measurement: ContextMeasurement
}

class ProviderInputLimitExceeded extends Error {}

/** Projects accepted values into one request; source lifetimes belong to the caller. */
function prepareTurnInput(input: TurnInput): PreparedProviderInput {
  input.signal.throwIfAborted()
  const history = projectToolHistory(input.history, input.toolContext)
  const request: ChatProviderStreamInput = {
    messages: input.prepareMessages(history),
    thinkingEffort: input.thinkingEffort,
    signal: input.signal
  }
  if (input.toolContext) request.tools = input.toolContext.definitions
  return { request, measurement: estimatePreparedContextTokens(request.messages, request.tools) }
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
    thinkingEffort: 'none',
    signal: input.signal
  }
}

/** Request-only budgets apply equally to fresh and replayed results; facts stay complete. */
function projectToolHistory(
  history: readonly ChatProviderMessage[],
  toolContext?: Pick<ToolContext, 'historyBudgets'>
): ChatProviderMessage[] {
  const projected = [...history]
  let remaining = RECENT_OBSERVATION_BYTES
  let newestBatch = true
  let firstShortened = history.length
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]
    if (message.role !== 'tool') continue
    const parts = message.parts.map((result) => {
      const limit =
        toolContext?.historyBudgets.get(result.toolName) ?? DEFAULT_TOOL_RESULT_HISTORY_BYTES
      const size = Buffer.byteLength(result.output)
      let budget = limit
      if (!result.isError && OBSERVATION_TOOLS.has(result.toolName)) {
        remaining -= Math.min(size, limit)
        if (
          !newestBatch &&
          remaining < 0 &&
          Math.min(size, limit) > OLDER_OBSERVATION_PREVIEW_BYTES
        ) {
          budget = OLDER_OBSERVATION_PREVIEW_BYTES
          firstShortened = index
        }
      }
      return size > budget ? shortenToolResult(result, budget) : result
    })
    projected[index] = { ...message, parts }
    newestBatch = false
  }
  // A Responses anchor after an edited result would silently restore the old
  // output from provider-owned state. Anchors before it still describe a valid prefix.
  for (let index = firstShortened + 1; index < projected.length; index++) {
    const message = projected[index]
    if (message.role === 'assistant' && message.replay?.provider === 'openai-responses') {
      const { replay: _replay, ...explicit } = message
      projected[index] = explicit
    }
  }
  return projected
}

function shortenToolResult(
  result: ChatProviderToolResultPart,
  budget: number
): ChatProviderToolResultPart {
  const bytes = Buffer.from(result.output)
  const contentBytes = budget - Buffer.byteLength(TOOL_RESULT_TRUNCATION_MARKER)
  if (contentBytes <= 0)
    return { ...result, output: TOOL_RESULT_TRUNCATION_MARKER.slice(0, budget) }
  const headBytes = Math.floor(contentBytes * 0.75)
  const tailBytes = contentBytes - headBytes
  let headEnd = headBytes
  while (headEnd > 0 && (bytes[headEnd] & 0xc0) === 0x80) headEnd -= 1
  let tailStart = bytes.byteLength - tailBytes
  while (tailStart < bytes.byteLength && (bytes[tailStart] & 0xc0) === 0x80) tailStart += 1
  return {
    ...result,
    output: `${bytes.subarray(0, headEnd).toString()}${TOOL_RESULT_TRUNCATION_MARKER}${bytes.subarray(tailStart).toString()}`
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

export { prepareTurnInput, prepareTextInput, ProviderInputLimitExceeded }
export type { PreparedProviderInput, SummarySourceMessage }
