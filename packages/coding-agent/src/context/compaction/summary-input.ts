import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ThinkingSelection
} from '@mico/ai-providers'
import { estimatePreparedContextTokens } from '../context-estimator'
import {
  prepareTextInput,
  ProviderInputLimitExceeded,
  type SummaryRun,
  type SummarySourceMessage
} from './text-input'

const MAX_SUMMARY_SOURCE_BYTES = 8 * 1024 * 1024
const MIN_PACKED_CHARS = 512

type EvidencePart = Exclude<ChatProviderMessage['parts'][number], { type: 'reasoning' }>

interface Evidence {
  role: ChatProviderMessage['role']
  part: EvidencePart
  messageIndex: number
  partIndex: number
  exchange?: { start: number; end: number }
  packed?: { record: SummarySourceMessage; chars: number }
}

interface SummaryCursor {
  index: number
  offset: number
}

interface SummaryBatch {
  request: ChatProviderStreamInput
  next: SummaryCursor
}

interface CompleteRecords {
  request: ChatProviderStreamInput
  records: SummarySourceMessage[]
}

function content(part: EvidencePart): string {
  if (part.type === 'text') return part.text
  return part.type === 'tool-call' ? part.argumentsJson : part.output
}

// Keep raw evidence for source limits and fragment offsets. Only a complete cold
// record may substitute runs. This never changes the live provider cache prefix.
function packRepetitions({ role, part }: Evidence): Evidence['packed'] {
  if (
    !(role === 'assistant' && part.type === 'text') &&
    !(role === 'tool' && part.type === 'tool-result')
  )
    return
  const text = content(part)
  if (text.length < MIN_PACKED_CHARS) return
  const separators = part.type === 'text' ? /[.!?][ \t]+|[。！？][ \t]*|\n/g : /\n/g
  const runs: SummaryRun[] = []
  let start = 0
  let literal = 0
  let previous = ''
  let count = 0
  const flush = () => {
    // Only encode a run when its duplicates outweigh the JSON metadata.
    if (count < 3 || previous.length * (count - 1) < 256) return
    const first = start - previous.length * count
    if (literal < first) runs.push(text.slice(literal, first))
    runs.push({ text: previous, count })
    literal = start
  }
  for (const match of text.matchAll(separators)) {
    const end = match.index + match[0].length
    const unit = text.slice(start, end)
    if (unit !== previous) {
      flush()
      previous = unit
      count = 0
    }
    count++
    start = end
  }
  flush()
  if (literal === 0) return
  if (literal < text.length) runs.push(text.slice(literal))
  const packed = part.type === 'text' ? { ...part, text: runs } : { ...part, output: runs }
  return { record: { role, parts: [packed] }, chars: JSON.stringify(runs).length }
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
  prepare: (count: number) => CompleteRecords | undefined
): CompleteRecords | undefined {
  let fit = 0
  let probe = 1
  let best: CompleteRecords | undefined
  while (probe <= count) {
    const candidate = prepare(probe)
    if (!candidate) break
    best = candidate
    fit = probe
    if (fit === count) return best
    probe = Math.min(count, probe * 2)
  }
  while (probe - fit > 1) {
    const middle = Math.floor((fit + probe) / 2)
    const candidate = prepare(middle)
    if (candidate) {
      best = candidate
      fit = middle
    } else probe = middle
  }
  return best
}

/** Plans consecutive evidence without consuming it until its summary succeeds. */
class SummaryInputPlan {
  private readonly evidence: Evidence[] = []
  private readonly instructions: string
  private readonly thinkingEffort: ThinkingSelection

  constructor(
    history: readonly ChatProviderMessage[],
    instructions: string,
    thinkingEffort: ThinkingSelection = 'none'
  ) {
    this.instructions = instructions
    this.thinkingEffort = thinkingEffort
    let bytes = 0
    let exchange: Evidence['exchange']
    for (const [messageIndex, message] of history.entries()) {
      if (message.role !== 'tool') exchange = undefined
      for (const [partIndex, part] of message.parts.entries()) {
        if (part.type === 'reasoning') continue
        const record: Evidence = { role: message.role, part, messageIndex, partIndex }
        bytes += Buffer.byteLength(JSON.stringify(record).replaceAll('<', '\\u003c'))
        if (bytes > MAX_SUMMARY_SOURCE_BYTES)
          throw new ProviderInputLimitExceeded(
            'The conversation summary source exceeds the 8 MiB application safety limit. The history is unchanged. Start a new conversation with the relevant details.'
          )
        record.packed = packRepetitions(record)
        // One assistant response can request multiple calls. Keep the whole
        // exchange together where possible, independent of result order.
        if (part.type === 'tool-call' && !exchange)
          exchange = { start: this.evidence.length, end: this.evidence.length }
        if (exchange) {
          exchange.end++
          record.exchange = exchange
        }
        this.evidence.push(record)
      }
    }
  }

  hasRemaining(cursor: SummaryCursor): boolean {
    return cursor.index < this.evidence.length
  }

  fixedInputTokens(previousSummary: string | undefined, signal: AbortSignal): number {
    const request = prepareTextInput({
      purpose: 'summary',
      instructions: this.instructions,
      history: [],
      previousSummary,
      thinkingEffort: this.thinkingEffort,
      signal
    })
    return estimatePreparedContextTokens(request.messages).estimatedInputTokens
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
          thinkingEffort: this.thinkingEffort,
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
    const prepareRange = (start: number, stop: number): CompleteRecords | undefined => {
      const records: SummarySourceMessage[] = []
      // Each probe starts at its own first record. A cut or overflow retry can never
      // refer across requests or point at a fragment of an earlier result.
      const outputs = new Map<string, { toolName: string; toolCallId: string; number: number }>()
      let chars = 0
      for (let index = start; index < stop; index++) {
        const evidence = this.evidence[index]
        const offset = index === cursor.index ? cursor.offset : 0
        const end = content(evidence.part).length
        const packed = offset === 0 ? evidence.packed : undefined
        const { part, role } = evidence
        if (
          role === 'tool' &&
          part.type === 'tool-result' &&
          !part.isError &&
          !offset &&
          (packed?.chars ?? end) >= MIN_PACKED_CHARS
        ) {
          const source = outputs.get(part.output)
          if (source?.toolName === part.toolName) {
            const output = {
              sameOutputAsRecord: source.number,
              sourceToolCallId: source.toolCallId
            }
            records.push({ role, parts: [{ ...part, output }] })
            continue
          }
          if (Buffer.byteLength(JSON.stringify(part.toolCallId)) <= 128) {
            outputs.set(part.output, {
              toolName: part.toolName,
              toolCallId: part.toolCallId,
              number: records.length + 1
            })
          }
        }
        chars += packed?.chars ?? end - offset
        if (chars > maxChars) return undefined
        records.push(packed?.record ?? fragment(evidence, offset, end))
      }
      const request = prepare(records)
      return request && { request, records }
    }
    const full = fitCompleteRecords(this.evidence.length - cursor.index, (count) =>
      prepareRange(cursor.index, cursor.index + count)
    )
    const prefix = full?.records ?? []
    const index = cursor.index + prefix.length
    const evidence = this.evidence[index]
    const exchange = evidence?.exchange
    if (full && !exchange) {
      // A standalone record that cannot fit even on its own must be split.
      // Start it here instead of spending a request on a short prefix alone.
      if (!evidence || prepareRange(index, index + 1)) {
        return { request: full.request, next: { index, offset: 0 } }
      }
    } else if (full && exchange) {
      if (exchange.start >= index || exchange.start < cursor.index)
        return { request: full.request, next: { index, offset: 0 } }
      // Avoid asking a provisional summary to carry the only copy of a call
      // until the result arrives. Defer a whole exchange if it can fit alone.
      if (exchange.start > cursor.index && prepareRange(exchange.start, exchange.end)) {
        const request = prepare(prefix.slice(0, exchange.start - cursor.index))
        if (request) return { request, next: { index: exchange.start, offset: 0 } }
      }
    }

    // Use any remaining space for the first uncovered record.
    const offset = index === cursor.index ? cursor.offset : 0
    const text = content(evidence.part)
    let low = offset + 1
    let high = Math.min(text.length - 1, offset + maxChars)
    let end = offset
    let request: ChatProviderStreamInput | undefined
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const candidateEnd = safeEnd(text, middle)
      const candidate =
        candidateEnd > offset
          ? prepare([...prefix, fragment(evidence, offset, candidateEnd)])
          : undefined
      if (candidate) {
        request = candidate
        end = candidateEnd
        low = middle + 1
      } else if (candidateEnd === offset) low = middle + 1
      else high = middle - 1
    }
    if (!request && full) return { request: full.request, next: { index, offset: 0 } }
    if (!request)
      throw new ProviderInputLimitExceeded(
        'The summary instructions, accumulated checkpoint, or evidence metadata leave no room for more evidence within the input budget. The history is unchanged. Shorten the conversation or use a model with more context.'
      )
    return { request, next: { index, offset: end } }
  }
}

export { SummaryInputPlan }
