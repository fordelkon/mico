import { createHash } from 'node:crypto'
import type {
  ChatProviderMessage,
  ChatProviderToolCallPart,
  ChatProviderToolResultPart
} from '@mico/ai-providers'
import * as z from 'zod'
import { estimateTextTokens } from './context-estimator'

// Only local observations already available to this attempt can be addressed.
// Never restore deleted memories, external responses, or a different session's history.
const LOCAL_OBSERVATIONS = new Set(['Read', 'Glob', 'Grep', 'Bash', 'RunToolProgram'])
const writeTarget = z.object({ file_path: z.string().min(1) })
type Observation = ChatProviderToolCallPart | ChatProviderToolResultPart

function settledFile(
  call: ChatProviderToolCallPart,
  result?: ChatProviderToolResultPart
): string | undefined {
  if (
    !result ||
    result.isError ||
    call.toolName !== result.toolName ||
    call.toolCallId !== result.toolCallId ||
    (call.toolName !== 'Write' && call.toolName !== 'Edit')
  )
    return
  try {
    return writeTarget.parse(JSON.parse(call.argumentsJson)).file_path
  } catch {
    return undefined
  }
}

const REPEATED_EDITS = 3

/** Consecutive single-file mutations without an intervening check are a
 * signal to verify, never a reason to grant permissions or stop the loop. */
function repeatedFileChanges(history: readonly ChatProviderMessage[], boundary: number): boolean {
  const start = history.length - 2 * REPEATED_EDITS
  if (start < boundary) return false
  let path: string | undefined
  for (let index = history.length - 1; index > start; index -= 2) {
    const results = history[index]
    const assistant = history[index - 1]
    if (results.role !== 'tool' || results.parts.length !== 1 || assistant.role !== 'assistant')
      return false
    const call = assistant.parts.find((part) => part.type === 'tool-call')
    if (!call) return false
    const target = settledFile(call, results.parts[0])
    if (!target || (path && target !== path)) return false
    path = target
  }
  return true
}

const PageSchema = z.object({
  offset: z.number().int().nonnegative(),
  text: z.string(),
  nextOffset: z.number().int().nonnegative().nullable()
})

/** A partially rendered schema or memory record can change its meaning.
 * A continuation offset for the uncut page would skip withheld entries. */
function searchPreview(result: ChatProviderToolResultPart) {
  const field =
    result.toolName === 'SearchMemory'
      ? 'records'
      : result.toolName === 'SearchMcpTools'
        ? 'tools'
        : result.toolName === 'SearchSkills'
          ? 'skills'
          : undefined
  if (!field) return
  try {
    const entries = z
      .array(z.unknown())
      .parse(JSON.parse(result.output)[field])
      .map((entry) => JSON.stringify(entry))
    const prefix = `{"${field}":[`
    const suffix = '],"truncated":true,"hint":"Narrow the search to recover omitted entries."}'
    const sizes = entries.map((entry) => Buffer.byteLength(entry) + 1)
    return (bytes: number): ChatProviderToolResultPart => {
      let remaining = bytes - prefix.length - suffix.length + 1
      let count = 0
      while (count < sizes.length && remaining >= sizes[count]) remaining -= sizes[count++]
      return { ...result, output: prefix + entries.slice(0, count).join(',') + suffix }
    }
  } catch {
    return undefined
  }
}

/** Shrink a retrieved page without breaking JSON or advancing past hidden text. */
function pagePreview(result: ChatProviderToolResultPart) {
  try {
    const page = PageSchema.parse(JSON.parse(result.output))
    return (bytes: number): ChatProviderToolResultPart => {
      let low = 0
      let high = Math.min(bytes, page.text.length)
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (Buffer.byteLength(JSON.stringify(page.text.slice(0, mid))) + 64 <= bytes) low = mid
        else high = mid - 1
      }
      if (low === page.text.length) return result
      if (splitsPair(page.text, low)) low--
      return {
        ...result,
        output: JSON.stringify({
          offset: page.offset,
          text: page.text.slice(0, low),
          nextOffset: page.offset + low
        })
      }
    }
  } catch {
    return undefined
  }
}

function splitsPair(text: string, index: number): boolean {
  const before = text.charCodeAt(index - 1)
  const after = text.charCodeAt(index)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}

const MAX_LATCHED_BUDGETS = 2_048
const MAX_INVALIDATED_RESPONSE_IDS = 2_048

type BudgetLatchKind = 'eviction' | 'duplicate'

interface BudgetLatch {
  budget: number
  kind: BudgetLatchKind
}

/** Index original journal strings by content. Provider call IDs can repeat across steps. */
class TurnObservations {
  readonly #hashes = new WeakMap<Observation, string>()
  readonly #outputs = new Map<string, string>()
  readonly #latchedBudgets = new Map<string, BudgetLatch>()
  readonly #invalidatedResponseIds = new Set<string>()

  /** Stable deterministic identity surviving structuredClone and cross-turn replay. */
  identityKey(result: ChatProviderToolResultPart): string {
    return `${result.toolCallId}:${this.#hash(result, result.output)}`
  }

  index(result: ChatProviderToolResultPart): string | undefined {
    if (result.isError || !LOCAL_OBSERVATIONS.has(result.toolName)) return
    return this.#store(result, result.output)
  }

  /** Monotonic byte ceiling keyed by deterministic identity so clones and replays never re-inflate. */
  latchBudget(
    result: ChatProviderToolResultPart,
    budget: number,
    occurrence = 0,
    kind: BudgetLatchKind = 'eviction'
  ): void {
    const key = this.#latchKey(result, occurrence)
    const existing = this.#latchedBudgets.get(key)
    if (existing === undefined) {
      if (this.#latchedBudgets.size >= MAX_LATCHED_BUDGETS) {
        const oldest = this.#latchedBudgets.keys().next().value
        if (oldest !== undefined) this.#latchedBudgets.delete(oldest)
      }
      this.#latchedBudgets.set(key, { budget, kind })
      return
    }
    if (budget < existing.budget) {
      this.#latchedBudgets.set(key, {
        budget,
        kind: existing.kind === 'eviction' || kind === 'eviction' ? 'eviction' : 'duplicate'
      })
    } else if (budget === existing.budget && kind === 'eviction' && existing.kind !== 'eviction') {
      this.#latchedBudgets.set(key, { budget, kind: 'eviction' })
    }
  }

  getLatchedBudget(result: ChatProviderToolResultPart, occurrence = 0): number | undefined {
    return this.#latchedBudgets.get(this.#latchKey(result, occurrence))?.budget
  }

  invalidateResponseId(responseId: string): void {
    if (this.#invalidatedResponseIds.has(responseId)) return
    if (this.#invalidatedResponseIds.size >= MAX_INVALIDATED_RESPONSE_IDS) {
      const oldest = this.#invalidatedResponseIds.values().next().value
      if (oldest !== undefined) this.#invalidatedResponseIds.delete(oldest)
    }
    this.#invalidatedResponseIds.add(responseId)
  }

  isResponseIdInvalidated(responseId: string): boolean {
    return this.#invalidatedResponseIds.has(responseId)
  }

  clear(): void {
    this.#outputs.clear()
    this.#latchedBudgets.clear()
    this.#invalidatedResponseIds.clear()
  }

  #latchKey(result: ChatProviderToolResultPart, occurrence: number): string {
    const base = this.identityKey(result)
    return occurrence > 0 ? `${base}#${occurrence}` : base
  }

  #hash(part: Observation, text: string): string {
    let hash = this.#hashes.get(part)
    if (!hash) {
      hash = createHash('sha256').update(text, 'utf16le').digest('hex').slice(0, 24)
      this.#hashes.set(part, hash)
    }
    return hash
  }

  #store(part: Observation, text: string): string {
    const handle = this.#hash(part, text)
    if (!this.#outputs.has(handle)) {
      this.#outputs.set(handle, text)
    }
    return handle
  }

  get(handle: string): string | undefined {
    return this.#outputs.get(handle)
  }

  /** Last resort after shrinking observations. Only a successful, adjacent
   * settlement can retire a file payload. Preserve the path, IDs and receipt.
   * The reference is deliberately not an executable Write or Edit input. */
  archiveWrites(messages: ChatProviderMessage[], deficit: number): number {
    let count = 0
    for (let i = 0; i < messages.length && deficit > 0; i++) {
      const message = messages[i]
      const results = messages[i + 1]
      if (message.role !== 'assistant' || results?.role !== 'tool') continue
      let callIndex = 0
      const parts = message.parts.map((part) => {
        if (part.type !== 'tool-call') return part
        const result = results.parts[callIndex++]
        if (deficit <= 0) return part
        const filePath = settledFile(part, result)
        if (!filePath) return part
        const handle = this.#store(part, part.argumentsJson)
        const argumentsJson = JSON.stringify({
          file_path: filePath,
          archivedArguments: `ReadToolResult handle=${handle}`
        })
        const saved = estimateTextTokens(part.argumentsJson) - estimateTextTokens(argumentsJson)
        if (saved <= 0) return part
        deficit -= saved
        count++
        return { ...part, argumentsJson }
      })
      if (parts.some((part, index) => part !== message.parts[index]))
        messages[i] = { ...message, parts }
    }
    return count
  }
}

export {
  TurnObservations,
  LOCAL_OBSERVATIONS,
  pagePreview,
  searchPreview,
  splitsPair,
  repeatedFileChanges
}
