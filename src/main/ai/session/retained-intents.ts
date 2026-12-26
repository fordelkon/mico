import { createHash, randomUUID } from 'node:crypto'

import { visibleRuns } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'

type RetainedUserIntentKind = 'user_message' | 'goal_spec' | 'explicit_restriction'

type RetainedUserIntentStoreDependencies = {
  database: SessionDatabase
  createId?: () => string
  now?: () => number
}

type RecordRetainedUserIntentInput = {
  runId?: string
  id?: string
  sessionId: string
  kind: RetainedUserIntentKind
  content: string
  createdAt?: number
}

type RecordSteeringRetainedIntentInput = {
  sessionId: string
  runId: string
  steeringId: string
  content: string
  createdAt?: number
}

type RetainedUserIntentEntry = {
  id: string
  sessionId: string
  seq: number
  kind: RetainedUserIntentKind
  content: string
  contentHash: string
  createdAt: number
}

type ListRetainedUserIntentsOptions = {
  maxEntries?: number
  maxTotalChars?: number
}

type ListRetainedUserIntentsResult = {
  entries: RetainedUserIntentEntry[]
  totalCount: number
  truncated: boolean
  integrityValid: boolean
}

type RetainedUserIntentRow = {
  id: string
  session_id: string
  seq: number
  kind: RetainedUserIntentKind
  content: string
  content_hash: string
  created_at: number
}

function computeRetainedIntentContentHash(
  sessionId: string,
  seq: number,
  kind: RetainedUserIntentKind,
  content: string
): string {
  return createHash('sha256')
    .update(`${sessionId}\0${seq}\0${kind}\0${content}`, 'utf8')
    .digest('hex')
}

function computeSteeringRetainedIntentId(sessionId: string, steeringId: string): string {
  const digest = createHash('sha256').update(`${sessionId}\0${steeringId}`, 'utf8').digest('hex')
  return `steering-${digest.slice(0, 32)}`
}

function toEntry(row: RetainedUserIntentRow): RetainedUserIntentEntry {
  return {
    id: row.id,
    sessionId: row.session_id,
    seq: row.seq,
    kind: row.kind,
    content: row.content,
    contentHash: row.content_hash,
    createdAt: row.created_at
  }
}

function normalizeBudgetLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return Number.POSITIVE_INFINITY
  return Math.max(0, Math.trunc(limit))
}

function selectWithinBudget(
  allEntries: readonly RetainedUserIntentEntry[],
  maxEntries: number,
  maxTotalChars: number
): RetainedUserIntentEntry[] {
  if (allEntries.length === 0 || maxEntries === 0 || maxTotalChars === 0) return []

  const selectedIndices = new Set<number>()
  let usedChars = 0

  const trySelect = (index: number): boolean => {
    if (selectedIndices.has(index)) return true
    if (selectedIndices.size >= maxEntries) return false
    const entry = allEntries[index]
    if (!entry) return false
    const length = entry.content.length
    if (usedChars + length > maxTotalChars) return false
    selectedIndices.add(index)
    usedChars += length
    return true
  }

  // 1. Always prioritize preserving the earliest root user intent.
  trySelect(0)

  // 2. Always prioritize preserving the most recent intent.
  if (allEntries.length > 1) {
    trySelect(allEntries.length - 1)
  }

  // 3. Preserve explicit restrictions and goal specifications before general intermediate turns.
  for (let index = 1; index < allEntries.length - 1; index += 1) {
    const entry = allEntries[index]
    if (entry && (entry.kind === 'explicit_restriction' || entry.kind === 'goal_spec')) {
      trySelect(index)
    }
  }

  // 4. Fill remaining budget from most recent intents backwards.
  for (let index = allEntries.length - 2; index >= 1; index -= 1) {
    if (selectedIndices.size >= maxEntries) break
    trySelect(index)
  }

  return [...selectedIndices]
    .sort((left, right) => left - right)
    .map((index) => allEntries[index])
    .filter((entry): entry is RetainedUserIntentEntry => entry !== undefined)
}

/**
 * Host-owned store over `retained_user_intents` preserving verbatim user turns,
 * Goal specifications, and explicit restrictions outside the compacted context window.
 * Every read verifies row `content_hash` values fail-closed (`integrityValid: false` on tampering).
 */
class RetainedUserIntentStore {
  readonly #database: SessionDatabase
  readonly #createId: () => string
  readonly #now: () => number

  constructor(dependencies: RetainedUserIntentStoreDependencies) {
    this.#database = dependencies.database
    this.#createId = dependencies.createId ?? randomUUID
    this.#now = dependencies.now ?? Date.now
  }

  record(input: RecordRetainedUserIntentInput): RetainedUserIntentEntry {
    if (input.content.trim().length === 0) {
      throw new Error('Retained user intent content cannot be empty.')
    }
    return this.#database.transaction(() => {
      const db = this.#database.connection
      if (input.id !== undefined) {
        const existing = db
          .prepare<[string], RetainedUserIntentRow>(
            `SELECT id, session_id, seq, kind, content, content_hash, created_at
             FROM retained_user_intents
             WHERE id = ?`
          )
          .get(input.id)
        if (existing) {
          if (
            existing.session_id === input.sessionId &&
            existing.kind === input.kind &&
            existing.content === input.content
          ) {
            return toEntry(existing)
          }
          throw new Error('Retained user intent ID already exists with different content.')
        }
      }

      const id = input.id ?? this.#createId()
      const createdAt = Math.max(0, Math.trunc(input.createdAt ?? this.#now()))
      const nextRow = db
        .prepare<[string], { next_seq: number }>(
          'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM retained_user_intents WHERE session_id = ?'
        )
        .get(input.sessionId)
      const seq = nextRow?.next_seq ?? 1
      const contentHash = computeRetainedIntentContentHash(
        input.sessionId,
        seq,
        input.kind,
        input.content
      )

      const result = db
        .prepare(
          `INSERT INTO retained_user_intents (
           id, session_id, seq, kind, content, content_hash, created_at, branch_id, run_id
         )
         SELECT ?, s.id, ?, ?, ?, ?, ?, s.active_branch_id, ?
         FROM sessions s
         WHERE s.id = ? AND (? IS NULL OR EXISTS (
           SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.branch_id = s.active_branch_id AND r.id = ?
         ))`
        )
        .run(
          id,
          seq,
          input.kind,
          input.content,
          contentHash,
          createdAt,
          input.runId ?? null,
          input.sessionId,
          input.runId ?? null,
          input.runId ?? null
        )
      if (!result.changes)
        throw new Error('The intent does not belong to the active session branch.')

      return {
        id,
        sessionId: input.sessionId,
        seq,
        kind: input.kind,
        content: input.content,
        contentHash,
        createdAt
      }
    })
  }

  /**
   * Idempotently mirrors an applied mid-turn steering update as a verbatim
   * `user_message` intent so user corrections survive context compaction.
   */
  recordSteering(input: RecordSteeringRetainedIntentInput): RetainedUserIntentEntry {
    return this.record({
      id: computeSteeringRetainedIntentId(input.sessionId, input.steeringId),
      sessionId: input.sessionId,
      runId: input.runId,
      kind: 'user_message',
      content: input.content,
      createdAt: input.createdAt
    })
  }

  list(sessionId: string, options?: ListRetainedUserIntentsOptions): ListRetainedUserIntentsResult {
    const rows = this.#database.connection
      .prepare<[string, string], RetainedUserIntentRow>(
        `SELECT i.id, i.session_id, i.seq, i.kind, i.content, i.content_hash, i.created_at
         FROM retained_user_intents i JOIN sessions s ON s.id = i.session_id
         WHERE i.session_id = ? AND (
           (i.run_id IS NULL AND i.branch_id = s.active_branch_id)
           OR i.run_id IN (${visibleRuns})
         )
         ORDER BY i.seq ASC`
      )
      .all(sessionId, sessionId)

    let integrityValid = true
    const allEntries: RetainedUserIntentEntry[] = []
    for (const row of rows) {
      const expectedHash = computeRetainedIntentContentHash(
        row.session_id,
        row.seq,
        row.kind,
        row.content
      )
      if (row.content_hash !== expectedHash) {
        integrityValid = false
      }
      allEntries.push(toEntry(row))
    }

    const totalCount = allEntries.length
    const maxEntries = normalizeBudgetLimit(options?.maxEntries)
    const maxTotalChars = normalizeBudgetLimit(options?.maxTotalChars)
    const totalChars = allEntries.reduce((sum, entry) => sum + entry.content.length, 0)

    if (totalCount <= maxEntries && totalChars <= maxTotalChars) {
      return {
        entries: allEntries,
        totalCount,
        truncated: false,
        integrityValid
      }
    }

    const selected = selectWithinBudget(allEntries, maxEntries, maxTotalChars)
    return {
      entries: selected,
      totalCount,
      truncated: selected.length < totalCount,
      integrityValid
    }
  }

  clearSession(sessionId: string): number {
    return this.#database.transaction(() => {
      const result = this.#database.connection
        .prepare('DELETE FROM retained_user_intents WHERE session_id = ?')
        .run(sessionId)
      return result.changes
    })
  }
}

export {
  computeRetainedIntentContentHash,
  computeSteeringRetainedIntentId,
  RetainedUserIntentStore
}
export type {
  ListRetainedUserIntentsOptions,
  ListRetainedUserIntentsResult,
  RecordRetainedUserIntentInput,
  RecordSteeringRetainedIntentInput,
  RetainedUserIntentEntry,
  RetainedUserIntentKind,
  RetainedUserIntentStoreDependencies
}
