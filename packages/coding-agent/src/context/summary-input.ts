import type { ChatProviderMessage, ChatProviderStreamInput } from '@mico/ai-providers'
import { estimatePreparedContextTokens } from './context-estimator'
import {
  prepareTextInput,
  ProviderInputLimitExceeded,
  type SummarySourceMessage
} from './provider-input'

const MAX_SUMMARY_SOURCE_BYTES = 8 * 1024 * 1024

type EvidencePart = Exclude<ChatProviderMessage['parts'][number], { type: 'reasoning' }>

interface Evidence {
  role: ChatProviderMessage['role']
  part: EvidencePart
  messageIndex: number
  partIndex: number
}

interface SummaryCursor {
  index: number
  offset: number
}

interface SummaryBatch {
  request: ChatProviderStreamInput
  next: SummaryCursor
}

function content(part: EvidencePart): string {
  if (part.type === 'text') return part.text
  return part.type === 'tool-call' ? part.argumentsJson : part.output
}

function fragment(evidence: Evidence, offset: number, end: number): SummarySourceMessage {
  const { part, role, messageIndex, partIndex } = evidence
  const text = content(part)
  const value = text.slice(offset, end)
  const sliced: EvidencePart =
    part.type === 'text'
      ? { ...part, text: value }
      : part.type === 'tool-call'
        ? { ...part, argumentsJson: value }
        : { ...part, output: value }
  const record = { role, parts: [sliced] }
  return offset || end < text.length
    ? { ...record, fragment: { messageIndex, partIndex, offset, totalChars: text.length } }
    : record
}

/** Text fragments use UTF-16 offsets but never split a Unicode code point. */
function safeEnd(text: string, end: number): number {
  const previous = text.charCodeAt(end - 1)
  const following = text.charCodeAt(end)
  return previous >= 0xd800 && previous <= 0xdbff && following >= 0xdc00 && following <= 0xdfff
    ? end - 1
    : end
}

/** Probe exponentially before bisecting so thousands of short records can share one request. */
function fitCompleteRecords(
  count: number,
  prepare: (count: number) => ChatProviderStreamInput | undefined
): { count: number; request: ChatProviderStreamInput } | undefined {
  let fit = 0
  let probe = 1
  let request: ChatProviderStreamInput | undefined
  while (probe <= count) {
    const candidate = prepare(probe)
    if (!candidate) break
    request = candidate
    fit = probe
    if (fit === count) return { count: fit, request }
    probe = Math.min(count, probe * 2)
  }
  while (probe - fit > 1) {
    const middle = Math.floor((fit + probe) / 2)
    const candidate = prepare(middle)
    if (candidate) {
      request = candidate
      fit = middle
    } else probe = middle
  }
  return request && { count: fit, request }
}

/** Plans consecutive evidence without consuming it until its summary succeeds. */
class SummaryInputPlan {
  private readonly evidence: Evidence[] = []

  constructor(
    history: readonly ChatProviderMessage[],
    private readonly instructions: string
  ) {
    let bytes = 0
    for (const [messageIndex, message] of history.entries()) {
      for (const [partIndex, part] of message.parts.entries()) {
        if (part.type === 'reasoning') continue
        const record = { role: message.role, part, messageIndex, partIndex }
        bytes += Buffer.byteLength(JSON.stringify(record).replaceAll('<', '\\u003c'))
        if (bytes > MAX_SUMMARY_SOURCE_BYTES)
          throw new ProviderInputLimitExceeded(
            'The conversation summary source exceeds the 8 MiB application safety limit. The history is unchanged. Start a new conversation with the relevant details.'
          )
        this.evidence.push(record)
      }
    }
  }

  hasRemaining(cursor: SummaryCursor): boolean {
    return cursor.index < this.evidence.length
  }

  next(
    cursor: SummaryCursor,
    previousSummary: string | undefined,
    inputBudgetTokens: number,
    signal: AbortSignal
  ): SummaryBatch {
    signal.throwIfAborted()
    if (!this.hasRemaining(cursor))
      throw new ProviderInputLimitExceeded(
        'No summary evidence is available. The history is unchanged.'
      )
    const prepare = (candidate: SummarySourceMessage[]): ChatProviderStreamInput | undefined => {
      try {
        const request = prepareTextInput({
          purpose: 'summary',
          instructions: this.instructions,
          history: candidate,
          previousSummary,
          signal
        })
        return estimatePreparedContextTokens(request.messages).estimatedInputTokens <=
          inputBudgetTokens
          ? request
          : undefined
      } catch (error) {
        if (error instanceof ProviderInputLimitExceeded) return undefined
        throw error
      }
    }
    // Even plain ASCII needs at least one estimated token per four UTF-16 units.
    // This upper bound avoids encoding a multi-megabyte suffix merely to reject it.
    const maxChars = inputBudgetTokens * 4
    const full = fitCompleteRecords(this.evidence.length - cursor.index, (count) => {
      const records: SummarySourceMessage[] = []
      let chars = 0
      for (let index = cursor.index; index < cursor.index + count; index++) {
        const evidence = this.evidence[index]
        const offset = index === cursor.index ? cursor.offset : 0
        const end = content(evidence.part).length
        chars += end - offset
        if (chars > maxChars) return undefined
        records.push(fragment(evidence, offset, end))
      }
      return prepare(records)
    })
    if (full)
      return { request: full.request, next: { index: cursor.index + full.count, offset: 0 } }

    // Split just the first oversized record, retaining call identity, outcome and offsets.
    const evidence = this.evidence[cursor.index]
    const text = content(evidence.part)
    let low = cursor.offset + 1
    let high = Math.min(text.length - 1, cursor.offset + maxChars)
    let end = cursor.offset
    let request: ChatProviderStreamInput | undefined
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const candidateEnd = safeEnd(text, middle)
      const candidate =
        candidateEnd > cursor.offset
          ? prepare([fragment(evidence, cursor.offset, candidateEnd)])
          : undefined
      if (candidate) {
        request = candidate
        end = candidateEnd
        low = middle + 1
      } else if (candidateEnd === cursor.offset) low = middle + 1
      else high = middle - 1
    }
    if (!request)
      throw new ProviderInputLimitExceeded(
        'The summary instructions, accumulated checkpoint, or evidence metadata leave no room for more evidence within the input budget. The history is unchanged. Shorten the conversation or use a model with more context.'
      )
    return { request, next: { index: cursor.index, offset: end } }
  }
}

export { SummaryInputPlan }
