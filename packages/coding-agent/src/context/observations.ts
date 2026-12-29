import { createHash } from 'node:crypto'
import type {
  ChatProviderMessage,
  ChatProviderToolCallPart,
  ChatProviderToolResultPart
} from '@mico/ai-providers'
import * as z from 'zod'
import { estimateTextTokens } from './context-estimator'
import { crushStructuredJsonObservation } from './smart-crusher'

// Only local workspace observations (and explicitly spilled MCP outputs) already
// available to this session can be addressed. Never restore deleted memories or
// a different session's history.
const LOCAL_OBSERVATIONS = new Set(['Read', 'Glob', 'Grep', 'Bash', 'RunCode', 'RunToolProgram'])
const INDEXABLE_OBSERVATIONS = new Set([...LOCAL_OBSERVATIONS, 'CallMcpTool'])
const writeTarget = z.object({ file_path: z.string().min(1) })
type Observation = ChatProviderToolCallPart | ChatProviderToolResultPart

interface ObservationSearchHit {
  handle: string
  toolName: string | null
  startLine: number
  endLine: number
  snippet: string
  score: number
}

interface ObservationLineSlice {
  text: string
  totalLines: number
  startLine: number
  endLine: number
}

interface ObservationRegexMatch {
  line: number
  text: string
}

interface ObservationStoreMeta {
  toolName?: string
  toolCallId?: string
  runId?: string
  kind?: string
}

interface ObservationBackingStore {
  get(handle: string): string | undefined
  has(handle: string): boolean
  put(handle: string, text: string, meta?: ObservationStoreMeta): void
  pinHandles?(handles: ReadonlySet<string>, checkpointId: string): number
  search?(query: string, options?: { handle?: string; limit?: number }): ObservationSearchHit[]
  readLines?(handle: string, startLine: number, endLine: number): ObservationLineSlice | undefined
  searchRegex?(
    handle: string,
    pattern: string,
    maxMatches?: number
  ): ObservationRegexMatch[] | undefined
}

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

function parseWriteFilePath(argumentsJson: string): string | undefined {
  try {
    return writeTarget.parse(JSON.parse(argumentsJson)).file_path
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
  let end = maxChars - 1
  if (end > 0 && splitsPair(collapsed, end)) end -= 1
  return `${collapsed.slice(0, end)}…`
}

const MAX_LATCHED_BUDGETS = 2_048
const MAX_INVALIDATED_RESPONSE_IDS = 2_048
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

interface ArchiveWritesOptions {
  /** Skip archiving settled writes whose adjacent tool message is the last tool message. */
  excludeLastBatch?: boolean
  /** Only archive arguments larger than `minBytes` UTF-8 bytes. */
  minBytes?: number
  /** Optional callback receiving the assistant message index whenever a write is archived. */
  onArchivedMessageIndex?: (messageIndex: number) => void
}

interface CachedArchivedCallPart {
  readonly rawArgumentsJson: string
  readonly handle: string
  readonly part: ChatProviderToolCallPart
}

/** Index original journal strings by content. Provider call IDs can repeat across steps. */
class TurnObservations {
  readonly #backingStore?: ObservationBackingStore
  readonly #hashes = new WeakMap<Observation, string>()
  readonly #archivedCallParts = new WeakMap<ChatProviderToolCallPart, CachedArchivedCallPart>()
  readonly #outputs = new Map<string, string>()
  readonly #meta = new Map<string, ObservationStoreMeta>()
  readonly #persistedHandles = new Set<string>()
  #latchedBudgets = new Map<string, BudgetLatch>()
  #latchedSnips = new Map<string, string>()
  #archivedWrites = new Set<string>()
  #appliedFoldKeys = new Set<string>()
  #firstSeenSteps = new Map<string, number>()
  #invalidatedResponseIds = new Set<string>()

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
    preview.#invalidatedResponseIds = new Set(this.#invalidatedResponseIds)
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

  /** Returns the stored handle for an already-indexed observation without mutating storage. */
  getHandle(result: ChatProviderToolResultPart): string | undefined {
    const handle = this.#hash(result, result.output)
    return this.has(handle) ? handle : undefined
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

  getFirstSeenStep(result: ChatProviderToolResultPart, occurrence = 0): number | undefined {
    return this.#firstSeenSteps.get(this.#latchKey(result, occurrence))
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

  /**
   * Re-applies all previously latched Write/Edit archival pointers onto projected
   * messages so archived file payloads never re-inflate on subsequent warm steps.
   */
  applyLatchedArchivedWrites(messages: ChatProviderMessage[]): number {
    if (this.#archivedWrites.size === 0) return 0
    let applied = 0
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i]
      if (message.role !== 'assistant') continue
      let changed = false
      const parts = message.parts.map((part) => {
        if (part.type !== 'tool-call') return part
        if (part.toolName !== 'Write' && part.toolName !== 'Edit') return part
        const handle = this.#hash(part, part.argumentsJson)
        if (!this.isWriteArchived(part.toolCallId, handle)) return part
        const cached = this.#archivedCallParts.get(part)
        if (
          cached !== undefined &&
          cached.rawArgumentsJson === part.argumentsJson &&
          cached.handle === handle &&
          cached.part.toolCallId === part.toolCallId &&
          cached.part.toolName === part.toolName
        ) {
          this.#store(part, part.argumentsJson, {
            toolName: part.toolName,
            toolCallId: part.toolCallId,
            kind: 'tool_input'
          })
          changed = true
          applied += 1
          return cached.part
        }
        const filePath = parseWriteFilePath(part.argumentsJson)
        if (!filePath) return part
        this.#store(part, part.argumentsJson, {
          toolName: part.toolName,
          toolCallId: part.toolCallId,
          kind: 'tool_input'
        })
        const argumentsJson = JSON.stringify({
          file_path: filePath,
          archivedArguments: `ReadToolResult handle=${handle}`
        })
        const archivedPart: ChatProviderToolCallPart = { ...part, argumentsJson }
        this.#archivedCallParts.set(part, {
          rawArgumentsJson: part.argumentsJson,
          handle,
          part: archivedPart
        })
        changed = true
        applied += 1
        return archivedPart
      })
      if (changed) {
        messages[i] = { ...message, parts }
      }
    }
    return applied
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
    this.#meta.clear()
    this.#persistedHandles.clear()
    this.#latchedBudgets.clear()
    this.#latchedSnips.clear()
    this.#archivedWrites.clear()
    this.#appliedFoldKeys.clear()
    this.#firstSeenSteps.clear()
    this.#invalidatedResponseIds.clear()
  }

  /**
   * QwenPaw Scroll retention across compaction: resets transient step latches and
   * invalidated response IDs while keeping up to `maxRetained` hot handles in RAM
   * and pinning all retained handles in the durable CAS backing store when a
   * `checkpointId` is provided.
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
    this.#invalidatedResponseIds.clear()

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

  /** Last resort after shrinking observations (and used for idle-TTL write archival).
   * Only a successful, adjacent settlement can retire a file payload. Preserve the path,
   * IDs and receipt, and latch the archived `(toolCallId, handle)` pair monotonically so
   * later warm steps never re-inflate the write arguments. */
  archiveWrites(
    messages: ChatProviderMessage[],
    deficit: number,
    options: ArchiveWritesOptions = {}
  ): number {
    let lastToolIndex = -1
    if (options.excludeLastBatch) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === 'tool') {
          lastToolIndex = i
          break
        }
      }
    }
    const minBytes = options.minBytes ?? 0
    let count = 0
    for (let i = 0; i < messages.length && deficit > 0; i += 1) {
      const message = messages[i]
      const results = messages[i + 1]
      if (message.role !== 'assistant' || results?.role !== 'tool') continue
      if (options.excludeLastBatch && i + 1 === lastToolIndex) continue
      let callIndex = 0
      const parts = message.parts.map((part) => {
        if (part.type !== 'tool-call') return part
        const result = results.parts[callIndex++]
        if (deficit <= 0) return part
        const filePath = settledFile(part, result)
        if (!filePath) return part
        if (minBytes > 0 && Buffer.byteLength(part.argumentsJson, 'utf8') <= minBytes) return part
        const handle = this.#store(part, part.argumentsJson, {
          toolName: part.toolName,
          toolCallId: part.toolCallId,
          kind: 'tool_input'
        })
        const argumentsJson = JSON.stringify({
          file_path: filePath,
          archivedArguments: `ReadToolResult handle=${handle}`
        })
        const saved = estimateTextTokens(part.argumentsJson) - estimateTextTokens(argumentsJson)
        if (saved <= 0) return part
        this.latchArchivedWrite(part.toolCallId, handle)
        deficit -= saved
        count += 1
        const archivedPart: ChatProviderToolCallPart = { ...part, argumentsJson }
        this.#archivedCallParts.set(part, {
          rawArgumentsJson: part.argumentsJson,
          handle,
          part: archivedPart
        })
        return archivedPart
      })
      if (parts.some((part, index) => part !== message.parts[index])) {
        messages[i] = { ...message, parts }
        options.onArchivedMessageIndex?.(i)
      }
    }
    return count
  }
}

export {
  HOT_OBSERVATION_MIN_BYTES,
  HOT_WINDOW_STEPS,
  INDEXABLE_OBSERVATIONS,
  LOCAL_OBSERVATIONS,
  TurnObservations,
  computeObservationHandle,
  crushStructuredJsonObservation,
  pagePreview,
  repeatedFileChanges,
  searchPreview,
  splitsPair
}
export type {
  ArchiveWritesOptions,
  BudgetLatch,
  BudgetLatchKind,
  ObservationBackingStore,
  ObservationLineSlice,
  ObservationRegexMatch,
  ObservationSearchHit,
  ObservationStoreMeta
}
