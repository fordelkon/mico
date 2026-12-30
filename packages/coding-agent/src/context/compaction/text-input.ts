import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ThinkingSelection
} from '@mico/ai-providers'

// Application resource ceiling, not a claim about any provider's context window.
const MAX_SUMMARY_INPUT_BYTES = 1024 * 1024
const SUMMARY_TASK_ANCHOR = 'Write the continuation checkpoint now as plain text only.'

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

class ProviderInputLimitExceeded extends Error {}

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

export type { SummaryInput, SummaryRun, SummarySourceMessage, TextInput }
export {
  MAX_SUMMARY_INPUT_BYTES,
  ProviderInputLimitExceeded,
  SUMMARY_TASK_ANCHOR,
  prepareTextInput,
  renderSummarySource
}
