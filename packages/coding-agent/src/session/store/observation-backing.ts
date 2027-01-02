import {
  readObservationLines,
  searchObservationEntries,
  searchObservationRegex
} from '../../context/observations/observation-store'
import type {
  ObservationBackingStore,
  ObservationLineSlice,
  ObservationRegexMatch,
  ObservationSearchHit,
  ObservationStoreMeta
} from '../../ports/session-store'

/** Lightweight per-session in-memory observation backing store supporting search, line slicing, and regex. */
class InMemoryObservationBackingStore implements ObservationBackingStore {
  private readonly blobs = new Map<string, { text: string; toolName: string | null }>()

  get(handle: string): string | undefined {
    return this.blobs.get(handle)?.text
  }

  has(handle: string): boolean {
    return this.blobs.has(handle)
  }

  put(handle: string, text: string, meta?: ObservationStoreMeta): void {
    this.blobs.set(handle, { text, toolName: meta?.toolName ?? null })
  }

  pinHandles(handles: ReadonlySet<string>, _checkpointId: string): number {
    let count = 0
    for (const handle of handles) {
      if (this.blobs.has(handle)) {
        count += 1
      }
    }
    for (const handle of this.blobs.keys()) {
      if (!handles.has(handle)) {
        this.blobs.delete(handle)
      }
    }
    return count
  }

  search(query: string, options?: { handle?: string; limit?: number }): ObservationSearchHit[] {
    return searchObservationEntries(this.entries(options?.handle), query, options)
  }

  readLines(handle: string, startLine: number, endLine: number): ObservationLineSlice | undefined {
    const blob = this.blobs.get(handle)
    if (!blob) return undefined
    return readObservationLines(blob.text, startLine, endLine)
  }

  searchRegex(
    handle: string,
    pattern: string,
    maxMatches?: number
  ): ObservationRegexMatch[] | undefined {
    const blob = this.blobs.get(handle)
    if (!blob) return undefined
    return searchObservationRegex(blob.text, pattern, maxMatches)
  }

  clear(): void {
    this.blobs.clear()
  }

  private *entries(handle?: string): Iterable<readonly [string, string, string | null]> {
    if (handle !== undefined) {
      const blob = this.blobs.get(handle)
      if (blob !== undefined) {
        yield [handle, blob.text, blob.toolName]
      }
      return
    }
    for (const [entryHandle, blob] of this.blobs.entries()) {
      yield [entryHandle, blob.text, blob.toolName]
    }
  }
}

export { InMemoryObservationBackingStore }
