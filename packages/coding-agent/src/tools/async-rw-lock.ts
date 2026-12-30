const MAX_PARALLEL_CALLS = 6

type LockWaiter = {
  readonly kind: 'read' | 'write'
  readonly grant: () => void
}

/**
 * Fair FIFO async read-write lock for tool batch scheduling.
 * Concurrent-safe tools acquire shared read locks (bounded by `maxConcurrentReads`);
 * exclusive/mutating tools acquire an exclusive write lock, draining in-flight reads
 * and blocking subsequent calls until settled.
 */
class AsyncRwLock {
  readonly #maxConcurrentReads: number
  #activeReaders = 0
  #activeWriter = false
  readonly #queue: LockWaiter[] = []

  constructor(maxConcurrentReads = MAX_PARALLEL_CALLS) {
    this.#maxConcurrentReads = Math.max(1, Math.floor(maxConcurrentReads))
  }

  async acquireRead(): Promise<() => void> {
    if (
      !this.#activeWriter &&
      this.#queue.length === 0 &&
      this.#activeReaders < this.#maxConcurrentReads
    ) {
      this.#activeReaders += 1
      return this.createRelease('read')
    }
    const deferred = Promise.withResolvers<void>()
    this.#queue.push({ kind: 'read', grant: deferred.resolve })
    await deferred.promise
    return this.createRelease('read')
  }

  async acquireWrite(): Promise<() => void> {
    if (!this.#activeWriter && this.#activeReaders === 0 && this.#queue.length === 0) {
      this.#activeWriter = true
      return this.createRelease('write')
    }
    const deferred = Promise.withResolvers<void>()
    this.#queue.push({ kind: 'write', grant: deferred.resolve })
    await deferred.promise
    return this.createRelease('write')
  }

  async withReadLock<T>(run: () => Promise<T>): Promise<T> {
    const release = await this.acquireRead()
    try {
      return await run()
    } finally {
      release()
    }
  }

  async withWriteLock<T>(run: () => Promise<T>): Promise<T> {
    const release = await this.acquireWrite()
    try {
      return await run()
    } finally {
      release()
    }
  }

  private createRelease(kind: 'read' | 'write'): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      if (kind === 'read') {
        this.#activeReaders -= 1
      } else {
        this.#activeWriter = false
      }
      this.drainQueue()
    }
  }

  private drainQueue(): void {
    if (this.#activeWriter) return
    while (this.#queue.length > 0) {
      const head = this.#queue[0]
      if (head.kind === 'write') {
        if (this.#activeReaders > 0) return
        this.#queue.shift()
        this.#activeWriter = true
        head.grant()
        return
      }
      if (this.#activeReaders >= this.#maxConcurrentReads) return
      this.#queue.shift()
      this.#activeReaders += 1
      head.grant()
    }
  }
}

export { AsyncRwLock, MAX_PARALLEL_CALLS }
