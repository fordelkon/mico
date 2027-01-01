import type { ChatMessage, TurnStreamChunk } from '@mico/protocol'
import { toStoredToolTrace, toToolTracePart, type StoredToolTrace } from './tool-trace'
import type { ChatProviderAssistantMessage } from '@mico/ai-providers'
import type { ToolExecutionTrace } from '@mico/agent-core'

type ToolPart = { type: 'tool'; trace?: StoredToolTrace }
type DisplayPart =
  { type: 'text' | 'reasoning'; chunks: string[] } | ToolPart | { type: 'steering'; id: string }
type InterruptedDisplayEntry =
  ChatProviderAssistantMessage | StoredToolTrace | { steeringId: string }

// The same ceiling bounds live deltas, saved text and reconstruction after an interruption.
const DEFAULT_MAX_ASSISTANT_TEXT_CHARS = 256 * 1024

const TRUNCATION_MARKER = '…'

/** Owns live and persisted display, including partial output when a turn stops. */
class TurnDisplayAssembler {
  #remaining: number
  readonly #chunks: string[] = []
  readonly #parts: DisplayPart[] = []
  readonly #segments = new Map<string, string[]>()
  readonly #tools = new Map<string, ToolPart>()
  #workerContinuation?: 'start' | 'streaming'

  constructor(maxLength: number) {
    this.#remaining = maxLength
  }

  /** Recover only durable output. Place settlements at the original tool intents even when reads raced. */
  static restore(this: void, entries: readonly InterruptedDisplayEntry[]): ChatMessage | undefined {
    const display = new TurnDisplayAssembler(DEFAULT_MAX_ASSISTANT_TEXT_CHARS)
    for (const entry of entries) {
      if ('steeringId' in entry) display.recordSteering(entry.steeringId)
      else if ('role' in entry) {
        for (const part of entry.parts) {
          if (part.type === 'tool-call') display.#observeTool(part.toolCallId)
          else {
            const visible = part.type === 'text' ? display.#appendText(part.text) : part.text
            if (visible) display.#parts.push({ type: part.type, chunks: [visible] })
          }
        }
      } else display.recordTrace(entry)
    }
    return display.buildMessage('stopped')
  }

  observeChunk(chunk: TurnStreamChunk): TurnStreamChunk | null {
    if (chunk.type === 'text-delta') {
      const separate = this.#workerContinuation === 'start'
      const visible = this.#appendText(separate && chunk.delta ? '\n\n' + chunk.delta : chunk.delta)
      if (!visible) return null
      // A provider may start a fresh text ID after a worker report. Keep the
      // paragraph break inside one saved part because IPC trims each part.
      const tail = this.#parts.at(-1)
      if (this.#workerContinuation && tail?.type === 'text') {
        this.#workerContinuation = 'streaming'
        tail.chunks.push(visible)
      } else {
        this.#appendPart('text', chunk.id, visible)
      }
      return { ...chunk, delta: visible }
    }
    if (chunk.type === 'reasoning-start') {
      this.#appendPart('reasoning', chunk.id, '')
    } else if (chunk.type === 'reasoning-delta') {
      this.#appendPart('reasoning', chunk.id, chunk.delta)
    } else if (chunk.type === 'tool-input-available' || chunk.type === 'tool-input-error') {
      this.#observeTool(chunk.toolCallId)
    }
    return chunk
  }

  continueAfterWorkerUpdate(): void {
    if (this.#parts.at(-1)?.type === 'text') this.#workerContinuation = 'start'
  }

  recordSteering(id: string): void {
    this.#startSegment({ type: 'steering', id })
  }

  #observeTool(toolCallId: string): void {
    const part: ToolPart = { type: 'tool' }
    this.#tools.set(toolCallId, part)
    this.#startSegment(part)
  }

  #startSegment(part: DisplayPart): void {
    this.#workerContinuation = undefined
    // Providers can reuse stream IDs after a tool call or steering update.
    this.#segments.clear()
    this.#parts.push(part)
  }

  recordTrace(trace: ToolExecutionTrace | StoredToolTrace): void {
    const part = this.#tools.get(trace.toolCallId)
    if (part) part.trace = 'status' in trace ? trace : toStoredToolTrace(trace)
  }

  buildMessage(completionState: 'complete' | 'stopped'): ChatMessage | undefined {
    const parts = this.#parts.flatMap<ChatMessage['parts'][number]>((part) => {
      if (part.type === 'steering') return [{ type: 'data-steering', data: part.id }]
      if (part.type === 'tool') return part.trace ? [toToolTracePart(part.trace)] : []
      const text = part.chunks.join('')
      return text.trim() ? [{ type: part.type, text }] : []
    })
    if (!parts.length && completionState === 'stopped' && !this.#chunks.length) return undefined
    return {
      role: 'assistant',
      parts: parts.length ? parts : [{ type: 'text', text: this.#chunks.join('') }],
      metadata: { completionState }
    }
  }

  /** Constant-time accumulation; previously emitted content is never changed. */
  #appendText(delta: string): string {
    if (this.#remaining <= 0 || !delta) return ''
    const visible =
      delta.length <= this.#remaining
        ? delta
        : delta.slice(0, Math.max(0, this.#remaining - TRUNCATION_MARKER.length)) +
          TRUNCATION_MARKER
    this.#chunks.push(visible)
    this.#remaining -= visible.length
    return visible
  }

  #appendPart(type: 'text' | 'reasoning', id: string, text: string): void {
    this.#workerContinuation = undefined
    const key = `${type}:${id}`
    const chunks = this.#segments.get(key)
    if (chunks) chunks.push(text)
    else {
      const first = [text]
      this.#segments.set(key, first)
      this.#parts.push({ type, chunks: first })
    }
  }
}

const restoreInterruptedReply = TurnDisplayAssembler.restore
export {
  TurnDisplayAssembler,
  DEFAULT_MAX_ASSISTANT_TEXT_CHARS,
  restoreInterruptedReply,
  type InterruptedDisplayEntry
}
