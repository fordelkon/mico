import { createHash } from 'node:crypto'
import type { ChatProviderToolCallPart, ChatProviderToolResultPart } from '@mico/ai-providers'
import { formatPreviewLine } from '@mico/protocol'
import type {
  ObservationBackingStore,
  ObservationLineSlice,
  ObservationRegexMatch,
  ObservationSearchHit,
  ObservationStoreMeta
} from '../../ports/session-store'
import { INDEXABLE_OBSERVATIONS } from '../../ports/tool-capabilities'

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

const DEFAULT_MAX_RETAINED_HANDLES = 16
const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 100
const MAX_SEARCH_SNIPPET_CHARS = 220
const DEFAULT_REGEX_MAX_MATCHES = 50

/** Searches observation `(handle, text, toolName)` entries by Unicode query tokens. */
function searchObservationEntries(
  entries: Iterable<readonly [string, string, string | null]>,
  query: string,
  options: { handle?: string; limit?: number } = {}
): ObservationSearchHit[] {
  const tokens = tokenizeSearchQuery(query)
  if (tokens.length === 0) return []
  const requestedLimit = options.limit ?? DEFAULT_SEARCH_LIMIT
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(requestedLimit)))
    : DEFAULT_SEARCH_LIMIT

  const hits: ObservationSearchHit[] = []
  for (const [handle, text, toolName] of entries) {
    if (options.handle !== undefined && handle !== options.handle) continue
    const lines = splitObservationLines(text)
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
          snippet: formatPreviewLine(lines[i], MAX_SEARCH_SNIPPET_CHARS),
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
            snippet: formatPreviewLine(joined, MAX_SEARCH_SNIPPET_CHARS),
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

/** Reads a 1-based inclusive line slice from an observation's text. */
function readObservationLines(
  text: string,
  startLine: number,
  endLine: number
): ObservationLineSlice {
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

/** Runs a line-oriented regex search on an observation's text. */
function searchObservationRegex(
  text: string,
  pattern: string,
  maxMatches = DEFAULT_REGEX_MAX_MATCHES
): ObservationRegexMatch[] {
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

/** Index original journal strings by content. Provider call IDs can repeat across steps. */
class ObservationEvidenceStore {
  readonly #backingStore?: ObservationBackingStore
  #hashes = new WeakMap<Observation, { text: string; handle: string }>()
  readonly #outputs = new Map<string, string>()
  readonly #meta = new Map<string, ObservationStoreMeta>()
  readonly #persistedHandles = new Set<string>()

  constructor(backingStore?: ObservationBackingStore) {
    if (backingStore !== undefined) {
      this.#backingStore = backingStore
    }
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
    return this.#store(this.#hash(result, result.output), result.output, {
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
    return this.#store(this.getToolInputHandle(call), call.argumentsJson, {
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
    return this.#store(computeObservationHandle(text), text, meta)
  }

  has(handle: string): boolean {
    if (this.#outputs.has(handle)) return true
    return this.#backingStore?.has(handle) ?? false
  }

  protected clearEvidence(): void {
    this.#hashes = new WeakMap()
    this.#outputs.clear()
    this.#meta.clear()
    this.#persistedHandles.clear()
  }

  /** Checkpoints pin all requested handles but retain only a bounded subset in memory. */
  protected retainEvidence(
    handles: ReadonlySet<string>,
    maxRetained = DEFAULT_MAX_RETAINED_HANDLES,
    checkpointId?: string
  ): number {
    let pinnedCount = 0
    if (checkpointId !== undefined && handles.size > 0 && this.#backingStore?.pinHandles) {
      pinnedCount = this.#backingStore.pinHandles(handles, checkpointId)
    }

    const limit = Number.isFinite(maxRetained) ? Math.max(0, Math.floor(maxRetained)) : 0
    if (limit === 0 || handles.size === 0) {
      this.clearEvidence()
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
    this.clearEvidence()
    for (const [handle, stored, meta] of retained) {
      this.#outputs.set(handle, stored)
      if (meta !== undefined) this.#meta.set(handle, meta)
      if (this.#backingStore) this.#persistedHandles.add(handle)
    }
    return Math.max(retained.length, pinnedCount)
  }

  #hash(part: Observation, text: string): string {
    const cached = this.#hashes.get(part)
    if (cached?.text === text) return cached.handle
    const handle = computeObservationHandle(text)
    this.#hashes.set(part, { text, handle })
    return handle
  }

  #store(handle: string, text: string, meta?: ObservationStoreMeta): string {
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
    return searchObservationEntries(this.#searchEntries(options.handle), query, options)
  }

  *#searchEntries(handle?: string): Iterable<readonly [string, string, string | null]> {
    if (handle !== undefined) {
      const text = this.get(handle)
      if (text !== undefined) {
        yield [handle, text, this.#meta.get(handle)?.toolName ?? null]
      }
      return
    }
    for (const [entryHandle, text] of this.#outputs.entries()) {
      yield [entryHandle, text, this.#meta.get(entryHandle)?.toolName ?? null]
    }
  }

  /** Reads a 1-based inclusive line slice via backing store or in-memory fallback. */
  readLines(handle: string, startLine: number, endLine: number): ObservationLineSlice | undefined {
    if (this.#backingStore?.readLines) {
      const fromBacking = this.#backingStore.readLines(handle, startLine, endLine)
      if (fromBacking !== undefined) return fromBacking
    }
    const text = this.get(handle)
    if (text === undefined) return undefined
    return readObservationLines(text, startLine, endLine)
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
    return searchObservationRegex(text, pattern, maxMatches)
  }
}

export {
  ObservationEvidenceStore,
  readObservationLines,
  searchObservationEntries,
  searchObservationRegex
}
