import { createHash } from 'node:crypto'
import type { ChatProviderToolCallPart, ChatProviderToolResultPart } from '@mico/ai-providers'
import { INDEXABLE_OBSERVATIONS, sliceUtf16Safe } from '@mico/protocol'
import type {
  ObservationBackingStore,
  ObservationLineSlice,
  ObservationRegexMatch,
  ObservationSearchHit,
  ObservationStoreMeta
} from '../../ports/observation-store'

type Observation = ChatProviderToolCallPart | ChatProviderToolResultPart

function splitObservationLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function computeObservationHandle(text: string): string {
  return createHash('sha256').update(text, 'utf16le').digest('hex').slice(0, 24)
}

function tokenizeSearchQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && /[\p{L}\p{N}]/u.test(token))
}

function trimSnippet(line: string, maxChars = 220): string {
  const collapsed = line.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${sliceUtf16Safe(collapsed, maxChars - 1)}…`
}

const MAX_LATCHED_BUDGETS = 2_048
const DEFAULT_MAX_RETAINED_HANDLES = 16
const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 100
const DEFAULT_REGEX_MAX_MATCHES = 50
/**
 * 2-turn hot window (NVlabs/SoL-Pi ObservationPack): medium-to-large read-only
 * observations (10 KiB < size <= 32 KiB) stay at full ingest size for the latest
 * 2 model requests / tool batches before becoming first-priority eviction candidates
 * during idle-TTL sweeps or sawtooth pressure.
 */
const HOT_WINDOW_STEPS = 2
const HOT_OBSERVATION_MIN_BYTES = 10 * 1024

type BudgetLatchKind = 'duplicate' | 'idle_ttl' | 'sawtooth_p1' | 'sawtooth_p2' | 'eviction'

const BUDGET_LATCH_KIND_PRIORITY = {
  duplicate: 1,
  eviction: 2,
  idle_ttl: 3,
  sawtooth_p1: 4,
  sawtooth_p2: 5
} as const satisfies Record<BudgetLatchKind, number>

interface BudgetLatch {
  readonly budget: number
  readonly kind: BudgetLatchKind
}

/** Index original journal strings by content. Provider call IDs can repeat across steps. */
class TurnObservations {
  readonly #backingStore?: ObservationBackingStore
  readonly #hashes = new WeakMap<Observation, string>()
  readonly #outputs = new Map<string, string>()
  readonly #meta = new Map<string, ObservationStoreMeta>()
  readonly #persistedHandles = new Set<string>()
  #latchedBudgets = new Map<string, BudgetLatch>()
  #latchedSnips = new Map<string, string>()
  #archivedWrites = new Set<string>()
  #appliedFoldKeys = new Set<string>()
  #firstSeenSteps = new Map<string, number>()

  constructor(backingStore?: ObservationBackingStore) {
    if (backingStore !== undefined) {
      this.#backingStore = backingStore
    }
  }

  /** Copy only bounded projection metadata. Candidate histories derive handles
   * from their own parts and must never publish artifacts to the session store. */
  forkForEstimate(): TurnObservations {
    const preview = new TurnObservations()
    preview.#latchedBudgets = new Map(this.#latchedBudgets)
    preview.#latchedSnips = new Map(this.#latchedSnips)
    preview.#archivedWrites = new Set(this.#archivedWrites)
    preview.#appliedFoldKeys = new Set(this.#appliedFoldKeys)
    preview.#firstSeenSteps = new Map(this.#firstSeenSteps)
    return preview
  }

  /** Stable deterministic identity surviving structuredClone and cross-turn replay. */
  identityKey(result: ChatProviderToolResultPart): string {
    return `${result.toolCallId}:${this.#hash(result, result.output)}`
  }

  /**
   * Indexes workspace observations (including `isError: true` logs from `Bash` /
   * `LOCAL_OBSERVATIONS` and `CallMcpTool` results) so bulky outputs get a
   * recoverable CAS handle and can age/shrink cleanly.
   */
  index(result: ChatProviderToolResultPart): string | undefined {
    if (!INDEXABLE_OBSERVATIONS.has(result.toolName)) return
    return this.#store(result, result.output, {
      toolName: result.toolName,
      toolCallId: result.toolCallId,
      kind: result.isError ? 'tool_error' : 'tool_output'
    })
  }

  /** Computes and memoizes the deterministic 24-hex CAS handle for a tool call's arguments. */
  getToolInputHandle(call: ChatProviderToolCallPart): string {
    return this.#hash(call, call.argumentsJson)
  }

  /** Persists a tool call's raw arguments JSON into CAS storage and returns its 24-hex handle. */
  storeToolInput(call: ChatProviderToolCallPart): string {
    return this.#store(call, call.argumentsJson, {
      toolName: call.toolName,
      toolCallId: call.toolCallId,
      kind: 'tool_input'
    })
  }

  /**
   * Persists an external or pre-spilled observation (e.g., MCP spill or pre-spill Bash log)
   * into RAM and the durable CAS backing store, returning its deterministic 24-hex handle.
   */
  storeExternal(text: string, meta?: ObservationStoreMeta): string {
    const handle = computeObservationHandle(text)
    if (!this.#outputs.has(handle)) {
      this.#outputs.set(handle, text)
    }
    if (meta !== undefined && !this.#meta.has(handle)) {
      this.#meta.set(handle, meta)
    }
    if (this.#backingStore && !this.#persistedHandles.has(handle)) {
      this.#backingStore.put(handle, text, meta)
      this.#persistedHandles.add(handle)
    }
    return handle
  }

  has(handle: string): boolean {
    if (this.#outputs.has(handle)) return true
    return this.#backingStore?.has(handle) ?? false
  }

  /**
   * Records the earliest model step index at which an observation appeared so
   * hot-window age (`currentStep - firstSeenStep`) remains monotonic across clones.
   */
  recordFirstSeenStep(
    result: ChatProviderToolResultPart,
    stepIndex: number,
    occurrence = 0
  ): number {
    const key = this.#latchKey(result, occurrence)
    const existing = this.#firstSeenSteps.get(key)
    if (existing !== undefined) return existing
    if (this.#firstSeenSteps.size >= MAX_LATCHED_BUDGETS) {
      const oldest = this.#firstSeenSteps.keys().next().value
      if (oldest !== undefined) this.#firstSeenSteps.delete(oldest)
    }
    this.#firstSeenSteps.set(key, stepIndex)
    return stepIndex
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
      this.#latchedBudgets.set(key, { budget, kind })
    } else if (
      budget === existing.budget &&
      BUDGET_LATCH_KIND_PRIORITY[kind] > BUDGET_LATCH_KIND_PRIORITY[existing.kind]
    ) {
      this.#latchedBudgets.set(key, { budget, kind })
    }
  }

  getLatchedBudget(result: ChatProviderToolResultPart, occurrence = 0): number | undefined {
    return this.#latchedBudgets.get(this.#latchKey(result, occurrence))?.budget
  }

  getLatchedBudgetEntry(
    result: ChatProviderToolResultPart,
    occurrence = 0
  ): BudgetLatch | undefined {
    return this.#latchedBudgets.get(this.#latchKey(result, occurrence))
  }

  /** Monotonically latches a Stage-3 zero-LLM snip receipt so superseded reads never re-inflate. */
  latchSnip(result: ChatProviderToolResultPart, receipt: string, occurrence = 0): void {
    const key = this.#latchKey(result, occurrence)
    if (this.#latchedSnips.has(key)) return
    if (this.#latchedSnips.size >= MAX_LATCHED_BUDGETS) {
      const oldest = this.#latchedSnips.keys().next().value
      if (oldest !== undefined) this.#latchedSnips.delete(oldest)
    }
    this.#latchedSnips.set(key, receipt)
  }

  getLatchedSnip(result: ChatProviderToolResultPart, occurrence = 0): string | undefined {
    return this.#latchedSnips.get(this.#latchKey(result, occurrence))
  }

  /** Returns `true` when at least one Write/Edit archival latch is active. */
  hasArchivedWrites(): boolean {
    return this.#archivedWrites.size > 0
  }

  /** Monotonically latches an archived Write/Edit `(toolCallId, handle)` pair. */
  latchArchivedWrite(toolCallId: string, handle: string): void {
    const key = `${toolCallId}:${handle}`
    if (this.#archivedWrites.has(key)) return
    if (this.#archivedWrites.size >= MAX_LATCHED_BUDGETS) {
      const oldest = this.#archivedWrites.values().next().value
      if (oldest !== undefined) this.#archivedWrites.delete(oldest)
    }
    this.#archivedWrites.add(key)
  }

  isWriteArchived(toolCallId: string, handle: string): boolean {
    return this.#archivedWrites.has(`${toolCallId}:${handle}`)
  }

  /** Records first-time fold application so only new folds invalidate OpenAI Responses anchors. */
  markFoldApplied(spanKey: string): boolean {
    if (this.#appliedFoldKeys.has(spanKey)) return false
    if (this.#appliedFoldKeys.size >= MAX_LATCHED_BUDGETS) {
      const oldest = this.#appliedFoldKeys.values().next().value
      if (oldest !== undefined) this.#appliedFoldKeys.delete(oldest)
    }
    this.#appliedFoldKeys.add(spanKey)
    return true
  }

  /** Clears a previously applied fold key so an updated fold re-triggers anchor invalidation and projection tracing. */
  unmarkFoldApplied(spanKey: string): void {
    this.#appliedFoldKeys.delete(spanKey)
  }

  clear(): void {
    this.#outputs.clear()
    this.#meta.clear()
    this.#persistedHandles.clear()
    this.#latchedBudgets.clear()
    this.#latchedSnips.clear()
    this.#archivedWrites.clear()
    this.#appliedFoldKeys.clear()
    this.#firstSeenSteps.clear()
  }

  /**
   * QwenPaw Scroll retention across compaction: resets transient step latches
   * while keeping up to `maxRetained` hot handles in RAM and pinning all
   * retained handles in the durable CAS backing store when a `checkpointId` is
   * provided.
   */
  pruneRetaining(
    handles: ReadonlySet<string>,
    maxRetained = DEFAULT_MAX_RETAINED_HANDLES,
    checkpointId?: string
  ): number {
    this.#latchedBudgets.clear()
    this.#latchedSnips.clear()
    this.#archivedWrites.clear()
    this.#appliedFoldKeys.clear()
    this.#firstSeenSteps.clear()

    let pinnedCount = 0
    if (checkpointId !== undefined && handles.size > 0 && this.#backingStore?.pinHandles) {
      pinnedCount = this.#backingStore.pinHandles(handles, checkpointId)
    }

    const limit = Number.isFinite(maxRetained) ? Math.max(0, Math.floor(maxRetained)) : 0
    if (limit === 0 || handles.size === 0) {
      this.#outputs.clear()
      this.#meta.clear()
      this.#persistedHandles.clear()
      return pinnedCount
    }

    const retained: Array<readonly [string, string, ObservationStoreMeta | undefined]> = []
    for (const handle of handles) {
      if (retained.length >= limit) break
      const stored = this.#outputs.get(handle) ?? this.#backingStore?.get(handle)
      if (stored !== undefined) {
        retained.push([handle, stored, this.#meta.get(handle)])
      }
    }
    this.#outputs.clear()
    this.#meta.clear()
    this.#persistedHandles.clear()
    for (const [handle, stored, meta] of retained) {
      this.#outputs.set(handle, stored)
      if (meta !== undefined) this.#meta.set(handle, meta)
      if (this.#backingStore) this.#persistedHandles.add(handle)
    }
    return Math.max(retained.length, pinnedCount)
  }

  #latchKey(result: ChatProviderToolResultPart, occurrence: number): string {
    const base = this.identityKey(result)
    return occurrence > 0 ? `${base}#${occurrence}` : base
  }

  #hash(part: Observation, text: string): string {
    let hash = this.#hashes.get(part)
    if (!hash) {
      hash = computeObservationHandle(text)
      this.#hashes.set(part, hash)
    }
    return hash
  }

  #store(part: Observation, text: string, meta?: ObservationStoreMeta): string {
    const handle = this.#hash(part, text)
    if (!this.#outputs.has(handle)) {
      this.#outputs.set(handle, text)
    }
    if (meta !== undefined && !this.#meta.has(handle)) {
      this.#meta.set(handle, meta)
    }
    if (this.#backingStore && !this.#persistedHandles.has(handle)) {
      this.#backingStore.put(handle, text, meta)
      this.#persistedHandles.add(handle)
    }
    return handle
  }

  get(handle: string): string | undefined {
    const cached = this.#outputs.get(handle)
    if (cached !== undefined) return cached
    const persisted = this.#backingStore?.get(handle)
    if (persisted !== undefined) {
      this.#outputs.set(handle, persisted)
      this.#persistedHandles.add(handle)
    }
    return persisted
  }

  /** Searches indexed session observations via FTS5 backing store or in-memory line fallback. */
  search(query: string, options: { handle?: string; limit?: number } = {}): ObservationSearchHit[] {
    if (this.#backingStore?.search) {
      return this.#backingStore.search(query, options)
    }
    const tokens = tokenizeSearchQuery(query)
    if (tokens.length === 0) return []
    const requestedLimit = options.limit ?? DEFAULT_SEARCH_LIMIT
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(requestedLimit)))
      : DEFAULT_SEARCH_LIMIT

    const candidates: Array<readonly [string, string]> = []
    if (options.handle !== undefined) {
      const text = this.get(options.handle)
      if (text !== undefined) candidates.push([options.handle, text])
    } else {
      for (const entry of this.#outputs.entries()) {
        candidates.push(entry)
      }
    }

    const hits: ObservationSearchHit[] = []
    for (const [handle, text] of candidates) {
      const lines = splitObservationLines(text)
      const toolName = this.#meta.get(handle)?.toolName ?? null
      let matchedInObservation = false
      for (let i = 0; i < lines.length; i += 1) {
        const lower = lines[i].toLowerCase()
        if (tokens.every((token) => lower.includes(token))) {
          let score = 0
          for (const token of tokens) {
            let pos = lower.indexOf(token)
            while (pos !== -1) {
              score += 1
              pos = lower.indexOf(token, pos + token.length)
            }
          }
          hits.push({
            handle,
            toolName,
            startLine: i + 1,
            endLine: i + 1,
            snippet: trimSnippet(lines[i]),
            score: score + 1
          })
          matchedInObservation = true
        }
      }
      if (!matchedInObservation && tokens.length > 1) {
        // Check a 4-line sliding window for multi-token matches spanning adjacent lines.
        const windowSize = 4
        for (let start = 0; start < lines.length; start += 1) {
          const end = Math.min(lines.length, start + windowSize)
          const joined = lines.slice(start, end).join('\n')
          const lower = joined.toLowerCase()
          if (tokens.every((token) => lower.includes(token))) {
            hits.push({
              handle,
              toolName,
              startLine: start + 1,
              endLine: end,
              snippet: trimSnippet(joined),
              score: tokens.length * 0.5
            })
            break
          }
        }
      }
    }

    hits.sort(
      (a, b) => b.score - a.score || a.handle.localeCompare(b.handle) || a.startLine - b.startLine
    )
    return hits.slice(0, limit)
  }

  /** Reads a 1-based inclusive line slice via backing store or in-memory fallback. */
  readLines(handle: string, startLine: number, endLine: number): ObservationLineSlice | undefined {
    if (this.#backingStore?.readLines) {
      const fromBacking = this.#backingStore.readLines(handle, startLine, endLine)
      if (fromBacking !== undefined) return fromBacking
    }
    const text = this.get(handle)
    if (text === undefined) return undefined
    const lines = splitObservationLines(text)
    const totalLines = lines.length
    const clampedStart = Math.max(1, Math.floor(startLine))
    const clampedEnd = Math.min(totalLines, Math.floor(endLine))
    if (totalLines === 0 || clampedStart > totalLines || clampedEnd < clampedStart) {
      return {
        text: '',
        totalLines,
        startLine: clampedStart,
        endLine: clampedStart - 1
      }
    }
    return {
      text: lines.slice(clampedStart - 1, clampedEnd).join('\n'),
      totalLines,
      startLine: clampedStart,
      endLine: clampedEnd
    }
  }

  /** Runs a line-oriented regex search on one observation via backing store or in-memory fallback. */
  searchRegex(
    handle: string,
    pattern: string,
    maxMatches = DEFAULT_REGEX_MAX_MATCHES
  ): ObservationRegexMatch[] | undefined {
    if (this.#backingStore?.searchRegex) {
      const fromBacking = this.#backingStore.searchRegex(handle, pattern, maxMatches)
      if (fromBacking !== undefined) return fromBacking
    }
    const text = this.get(handle)
    if (text === undefined) return undefined
    const regex = new RegExp(pattern)
    const limit = Number.isFinite(maxMatches)
      ? Math.max(0, Math.floor(maxMatches))
      : DEFAULT_REGEX_MAX_MATCHES
    const lines = splitObservationLines(text)
    const matches: ObservationRegexMatch[] = []
    for (let i = 0; i < lines.length && matches.length < limit; i += 1) {
      if (regex.test(lines[i])) {
        matches.push({ line: i + 1, text: lines[i] })
      }
    }
    return matches
  }
}

export { HOT_OBSERVATION_MIN_BYTES, HOT_WINDOW_STEPS, TurnObservations }
export type { BudgetLatch, BudgetLatchKind }
