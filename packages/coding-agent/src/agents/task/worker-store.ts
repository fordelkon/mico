import type { ChatProvider, ProviderStreamPart } from '@mico/ai-providers'
import { MAX_RESUMABLE_WORKERS } from '@mico/protocol/schemas'
import type { ResumableWorkerSnapshot } from './types'

const MAX_WORKER_STREAM_BYTES = 512 * 1024
const WORKER_READ_HISTORY_BYTES = 4_096
const WORKER_EXTRA_TOOL_HISTORY_BYTES = 8_192
const HANDLE_RE = /^[a-f0-9]{24}$/

/**
 * Bounded per-session LRU store of resumable subagent worker snapshots (`MAX_RESUMABLE_WORKERS = 8`)
 * with strict mutual exclusion preventing concurrent resumption of an active worker.
 */
class SubagentWorkerStore {
  readonly #maxWorkers: number
  readonly #snapshots = new Map<string, ResumableWorkerSnapshot>()
  readonly #inFlight = new Set<string>()

  constructor(maxWorkers = MAX_RESUMABLE_WORKERS) {
    this.#maxWorkers = Math.max(1, Math.min(MAX_RESUMABLE_WORKERS, Math.floor(maxWorkers)))
  }

  get maxWorkers(): number {
    return this.#maxWorkers
  }

  get size(): number {
    return this.#snapshots.size
  }

  isInFlight(workerId: string): boolean {
    return this.#inFlight.has(workerId)
  }

  acquireInFlight(workerId: string): boolean {
    if (this.#inFlight.has(workerId)) return false
    this.#inFlight.add(workerId)
    return true
  }

  releaseInFlight(workerId: string): void {
    this.#inFlight.delete(workerId)
  }

  get(workerId: string): ResumableWorkerSnapshot | undefined {
    const existing = this.#snapshots.get(workerId)
    if (!existing) return undefined
    // Refresh LRU recency.
    this.#snapshots.delete(workerId)
    this.#snapshots.set(workerId, existing)
    return existing
  }

  has(workerId: string): boolean {
    return this.#snapshots.has(workerId)
  }

  set(snapshot: ResumableWorkerSnapshot): void {
    if (this.#snapshots.has(snapshot.workerId)) {
      this.#snapshots.delete(snapshot.workerId)
    }
    this.#snapshots.set(snapshot.workerId, snapshot)
    while (this.#snapshots.size > this.#maxWorkers) {
      let evictedKey: string | undefined
      for (const candidateKey of this.#snapshots.keys()) {
        if (!this.#inFlight.has(candidateKey)) {
          evictedKey = candidateKey
          break
        }
      }
      if (evictedKey === undefined) break
      this.#snapshots.delete(evictedKey)
    }
  }

  delete(workerId: string): boolean {
    if (this.#inFlight.has(workerId)) return false
    return this.#snapshots.delete(workerId)
  }

  listWorkerIds(): readonly string[] {
    return [...this.#snapshots.keys()]
  }

  clear(): void {
    this.#snapshots.clear()
    this.#inFlight.clear()
  }
}

class SubagentWorkerError extends Error {}

function boundedSubagentProvider(provider: ChatProvider): ChatProvider {
  let bytes = 0
  return {
    getModelCapabilities: provider.getModelCapabilities,
    async stream(input) {
      const stream = await provider.stream(input)
      return (async function* (): AsyncGenerator<ProviderStreamPart> {
        for await (const part of stream) {
          input.signal.throwIfAborted()
          bytes += Buffer.byteLength(JSON.stringify(part))
          if (bytes > MAX_WORKER_STREAM_BYTES) {
            throw new SubagentWorkerError(
              'The subagent stream output budget was reached. Narrow the assignment.'
            )
          }
          yield part
        }
      })()
    }
  }
}

export {
  HANDLE_RE,
  SubagentWorkerError,
  SubagentWorkerStore,
  WORKER_EXTRA_TOOL_HISTORY_BYTES,
  WORKER_READ_HISTORY_BYTES,
  boundedSubagentProvider
}
