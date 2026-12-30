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

/** Optional restart-durable CAS + search observation backing store port for `ReadToolResult`. */
interface ObservationStore {
  getObservationBackingStore?(sessionId: string): ObservationBackingStore
}

export type {
  ObservationBackingStore,
  ObservationLineSlice,
  ObservationRegexMatch,
  ObservationSearchHit,
  ObservationStore,
  ObservationStoreMeta
}
