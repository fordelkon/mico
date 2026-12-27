import type { ChatMessage } from '@mico/protocol'
import type { UIMessageChunk } from 'ai'
import {
  toDisplayToolTrace,
  toToolTracePart,
  type StoredToolTrace
} from './tool-trace-presentation'
import type { ChatProviderAssistantMessage } from '@mico/ai-providers'
import type { ToolExecutionTrace } from '@mico/agent-core'

type Chain<T> = { readonly value: T; readonly previous: Chain<T> | undefined }
type DisplayPart = { type: 'text' | 'reasoning' | 'tool' | 'steering'; key: string }
type InterruptedDisplayEntry =
  ChatProviderAssistantMessage | StoredToolTrace | { steeringId: string }

// The same ceiling bounds live deltas, saved text and reconstruction after an interruption.
const DEFAULT_MAX_ASSISTANT_TEXT_CHARS = 256 * 1024

const TRUNCATION_MARKER = '…'

/** Owns live and persisted display, including partial output when a turn stops. */
class TurnDisplayAssembler {
  #chunks: Chain<string> | undefined
  #length = 0
  #sealed = false
  readonly #maxLength: number
  #sequence: Chain<DisplayPart> | undefined
  readonly #segments = new Map<string, Chain<string>>()
  readonly #traces = new Map<string, ToolExecutionTrace | StoredToolTrace>()
  readonly #toolPositions = new Map<string, string>()
  #toolCount = 0
  #segment = 0
  #workerContinuation?: 'start' | 'streaming'

  constructor(maxLength: number) {
    this.#maxLength = maxLength
  }

  /** Recover only durable output. Place settlements at the original tool intents even when reads raced. */
  static restore(this: void, entries: readonly InterruptedDisplayEntry[]): ChatMessage | undefined {
    const display = new TurnDisplayAssembler(DEFAULT_MAX_ASSISTANT_TEXT_CHARS)
    let segment = 0
    for (const entry of entries) {
      if ('steeringId' in entry) display.recordSteering(entry.steeringId)
      else if ('role' in entry) {
        for (const part of entry.parts) {
          if (part.type === 'tool-call') display.#observeTool(part.toolCallId)
          else {
            const visible = part.type === 'text' ? display.#appendText(part.text) : part.text
            if (visible) display.#appendPart(part.type, String(++segment), visible)
          }
        }
      } else display.recordTrace(entry)
    }
    return display.buildMessage('stopped')
  }

  observeChunk(chunk: UIMessageChunk): UIMessageChunk | null {
    if (chunk.type === 'text-delta') {
      const separate = this.#workerContinuation === 'start'
      const visible = this.#appendText(separate && chunk.delta ? '\n\n' + chunk.delta : chunk.delta)
      if (!visible) return null
      // A provider may start a fresh text ID after a worker report. Keep the
      // paragraph break inside one saved part because IPC trims each part.
      const tail = this.#sequence?.value
      if (this.#workerContinuation && tail?.type === 'text') {
        this.#workerContinuation = 'streaming'
        this.#segments.set(tail.key, { value: visible, previous: this.#segments.get(tail.key) })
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
    if (this.#sequence?.value.type === 'text') this.#workerContinuation = 'start'
  }

  recordSteering(id: string): void {
    this.#workerContinuation = undefined
    // A provider may reuse its text chunk IDs across the two model calls.
    this.#segment++
    this.#sequence = { value: { type: 'steering', key: id }, previous: this.#sequence }
  }

  #observeTool(toolCallId: string): void {
    this.#workerContinuation = undefined
    this.#segment++
    const key = `${++this.#toolCount}:${toolCallId}`
    this.#toolPositions.set(toolCallId, key)
    this.#sequence = { value: { type: 'tool', key }, previous: this.#sequence }
  }

  recordTrace(trace: ToolExecutionTrace | StoredToolTrace): void {
    const key = this.#toolPositions.get(trace.toolCallId)
    if (key) this.#traces.set(key, trace)
  }

  buildMessage(completionState: 'complete' | 'stopped'): ChatMessage | undefined {
    const parts = ordered(this.#sequence).flatMap<ChatMessage['parts'][number]>((part) => {
      if (part.type === 'steering') return [{ type: 'data-steering', data: part.key }]
      if (part.type === 'tool') {
        const trace = this.#traces.get(part.key)
        if (!trace) return []
        return ['status' in trace ? toToolTracePart(trace) : toDisplayToolTrace(trace)]
      }
      const text = ordered(this.#segments.get(part.key)).join('')
      return text.trim() ? [{ type: part.type, text }] : []
    })
    if (!parts.length && completionState === 'stopped' && !this.#text()) return undefined
    return {
      role: 'assistant',
      parts: parts.length ? parts : [{ type: 'text', text: this.#text() }],
      metadata: { completionState }
    }
  }

  /** Constant-time accumulation; previously emitted content is never changed. */
  #appendText(delta: string): string {
    if (this.#sealed) return ''
    const remaining = this.#maxLength - this.#length
    if (remaining <= 0) {
      this.#sealed = true
      return ''
    }
    const visible =
      delta.length <= remaining
        ? delta
        : delta.slice(0, Math.max(0, remaining - TRUNCATION_MARKER.length)) + TRUNCATION_MARKER
    this.#chunks = { value: visible, previous: this.#chunks }
    this.#length += visible.length
    if (delta.length > remaining) this.#sealed = true
    return visible
  }

  #text(): string {
    return ordered(this.#chunks).join('')
  }

  #appendPart(type: 'text' | 'reasoning', id: string, text: string): void {
    this.#workerContinuation = undefined
    const key = `${this.#segment}:${type}:${id}`
    const previous = this.#segments.get(key)
    if (!previous) this.#sequence = { value: { type, key }, previous: this.#sequence }
    this.#segments.set(key, { value: text, previous })
  }
}

function ordered<T>(head: Chain<T> | undefined): T[] {
  function* values(): Generator<T> {
    for (let node = head; node; node = node.previous) yield node.value
  }
  return Array.from(values()).reverse()
}

const restoreInterruptedReply = TurnDisplayAssembler.restore
export {
  TurnDisplayAssembler,
  DEFAULT_MAX_ASSISTANT_TEXT_CHARS,
  restoreInterruptedReply,
  type InterruptedDisplayEntry
}
