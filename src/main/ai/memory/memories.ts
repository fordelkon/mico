/**
 * Persistent main-process MVCC bi-temporal SQLite memory store (`Memories`).
 *
 * Coordinates initialization, serialized writes, UI management dispatch,
 * time-travel queries, non-destructive rollbacks, and turn-pinned context handles.
 */
import { resolve } from 'node:path'
import { MemoryDatabase } from '@main/data/memory/database'
import {
  type MemoryContext,
  type MemoryForgetInput,
  type MemoryReceipt,
  type MemoryRecord,
  type MemoryRememberInput,
  MemoryRememberInputSchema,
  type MemoryScope
} from '@mico/coding-agent'
import type { MemoryRequest, MemoryResult } from '@shared/ipc/schemas/memory'
import { createMemoryContextSnapshot, type MemoryBinding } from './context-snapshot'
import { enrichEvidenceMetadata } from './evidence'
import { dispatchMemoryManage } from './manage-dispatcher'
import { commitMemoryMutation, commitMemoryRollback } from './mutations'
import { MemoryRepository } from './repository'
import type { MemoryVersionRecord } from './schema'
import {
  assertWriteAuthorityAllowed,
  type BoundScope,
  bindMemoryScopes,
  type RecallSettings,
  type WriteAuthority
} from './write-guard'

interface MemoriesOptions {
  directory: string
}

/** One main-process MVCC SQLite owner per directory. */
class Memories {
  readonly #directory: string
  readonly #database: MemoryDatabase
  readonly #repository: MemoryRepository
  #initPromise?: Promise<void>
  #writeQueue: Promise<void> = Promise.resolve()

  constructor({ directory }: MemoriesOptions) {
    this.#directory = directory === ':memory:' ? ':memory:' : resolve(directory)
    this.#database = new MemoryDatabase({ directory: this.#directory })
    this.#repository = new MemoryRepository(this.#database)
  }

  /** Eagerly opens `memory.db` and applies schema migrations if needed. */
  async initialize(): Promise<void> {
    this.#initPromise ??= this.#database.initialize()
    try {
      await this.#initPromise
    } catch (error) {
      this.#initPromise = undefined
      throw error
    }
  }

  /** Closes the underlying SQLite connection and resets cached handles cleanly. */
  close(): void {
    this.#database.close()
    this.#initPromise = undefined
  }

  async #readSettings(): Promise<RecallSettings> {
    await this.initialize()
    return this.#repository.readSettingsSync()
  }

  #enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#writeQueue.then(operation, operation)
    this.#writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  /** Resolve only the host-bound citation. A forgotten entry cannot disclose old chat links. */
  getSourceAnchor(input: {
    scope: MemoryScope
    projectId?: string | null
    key: string
    revision: number
  }): { sessionId: string; sourceEventSeq: number; sourceQuote?: string } | null {
    if (!this.#database.isInitialized) return null
    const bound = bindMemoryScopes(input.scope === 'project' ? input.projectId : undefined).select(
      input.scope
    )
    return this.#repository.getSourceAnchor(bound, input.key, input.revision)
  }

  /** Returns the complete bi-temporal version history for a key ordered by revision ascending. */
  async getVersionHistory(
    scope: MemoryScope,
    projectId: string | null | undefined,
    key: string
  ): Promise<MemoryVersionRecord[]> {
    const bound = bindMemoryScopes(scope === 'project' ? projectId : undefined).select(scope)
    await this.initialize()
    return this.#repository.getVersionHistory(bound, key)
  }

  /** Returns active memories visible as of a specific MVCC `commitSeq`. */
  async asOf(
    commitSeq: number,
    options: { projectId?: string | null; scope?: MemoryScope } = {}
  ): Promise<MemoryRecord[]> {
    const { scopes, select } = bindMemoryScopes(options.projectId)
    const targetScopes = options.scope ? [select(options.scope)] : scopes
    await this.initialize()
    return this.#repository.queryRecords(targetScopes, {
      pinnedCommitSeq: commitSeq,
      ownCommitSeqs: new Set<number>()
    })
  }

  /**
   * Non-destructively rolls a key back to `targetRevision` by appending a new
   * version copying the historical revision's payload and evidence.
   */
  async rollback(
    scope: MemoryScope,
    projectId: string | null | undefined,
    key: string,
    targetRevision: number,
    expectedRevision?: number
  ): Promise<MemoryReceipt> {
    if (!Number.isInteger(targetRevision) || targetRevision <= 0) {
      throw new Error('Target revision must be a positive integer.')
    }
    const bound = bindMemoryScopes(scope === 'project' ? projectId : undefined).select(scope)
    return this.#enqueueWrite(async () => {
      await this.initialize()
      return commitMemoryRollback(
        this.#database,
        this.#repository,
        bound,
        key,
        targetRevision,
        expectedRevision
      )
    })
  }

  manage(rawRequest: MemoryRequest, cwd?: string): Promise<MemoryResult> {
    return dispatchMemoryManage(
      {
        initialize: () => this.initialize(),
        enqueueWrite: (operation) => this.#enqueueWrite(operation),
        repository: this.#repository,
        mutate: (scope, input, deleted, authority, signal) =>
          this.#mutate(scope, input, deleted, authority, signal),
        getVersionHistory: (scope, projectId, key) => this.getVersionHistory(scope, projectId, key),
        rollback: (scope, projectId, key, targetRevision, expectedRevision) =>
          this.rollback(scope, projectId, key, targetRevision, expectedRevision)
      },
      rawRequest,
      cwd
    )
  }

  openContext(binding: MemoryBinding = {}): MemoryContext {
    return createMemoryContextSnapshot(
      {
        initialize: () => this.initialize(),
        readSettings: () => this.#readSettings(),
        repository: this.#repository,
        mutate: (scope, input, deleted, authority, signal) =>
          this.#mutate(scope, input, deleted, authority, signal)
      },
      binding
    )
  }

  #mutate(
    scope: BoundScope,
    input: MemoryRememberInput | MemoryForgetInput,
    deleted: boolean,
    authority: WriteAuthority,
    signal?: AbortSignal
  ): Promise<{ receipt: MemoryReceipt; commitSeq: number }> {
    return this.#enqueueWrite(async () => {
      signal?.throwIfAborted()
      const remembered = deleted ? undefined : MemoryRememberInputSchema.parse(input)
      if (remembered) {
        assertWriteAuthorityAllowed(remembered, authority.taintLevel)
      }

      await this.initialize()
      signal?.throwIfAborted()

      // Best-effort workspace evidence enrichment (normalizedTokenSha + line bounds) outside SQLite tx.
      const enrichedEvidence =
        remembered?.evidence?.length && !deleted
          ? await enrichEvidenceMetadata(remembered.evidence, authority.cwd)
          : []
      signal?.throwIfAborted()

      return commitMemoryMutation({
        database: this.#database,
        repository: this.#repository,
        scope,
        input,
        remembered,
        deleted,
        authority,
        enrichedEvidence
      })
    })
  }
}

export type { MemoriesOptions, MemoryBinding }
export { Memories }
