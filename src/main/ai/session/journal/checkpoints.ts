import { canonicalJson } from '@main/data/canonical-json'
import { CasBlobStore } from '@main/data/cas-blob-store'
import { visibleCheckpoints, visibleNodes } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import * as z from 'zod'
import { assertDigestMatches, digest, readVerifiedBlob } from './event-integrity'

const ContextCheckpointSchema = z
  .object({
    trigger: z.enum(['manual', 'auto']),
    summary: z
      .string()
      .min(1)
      .max(100_000)
      .refine((value) => value.trim().length > 0),
    coverage: z.object({ throughSequence: z.number().int().positive() }),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict()
type ContextCheckpoint = z.infer<typeof ContextCheckpointSchema>

/**
 * Durable outcome record for one manual compaction attempt. A summary
 * rejection, a changed source or session profile, and a cancellation all land
 * here so a later process can explain why no checkpoint was accepted.
 */
const CompactionNoticeSchema = z
  .object({
    reason: z.enum(['rejected', 'source_changed', 'profile_changed', 'cancelled', 'failed']),
    message: z.string().min(1).max(2_000),
    coverage: z.object({ throughSequence: z.number().int().positive() }),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict()
type CompactionNotice = z.infer<typeof CompactionNoticeSchema>

/** Expected business rejection while selecting a safe compaction boundary. */
class CheckpointBoundaryRejected extends Error {}

type CompactionNodeRow = {
  id: string
  run_id: string | null
  session_sequence: number
  kind: string
  payload_blob_digest: string | null
  payload_digest: string
}

type StoredCheckpointRow = {
  id: string
  branch_id: string
  through_sequence: number
  source_digest: string
  trigger: string
  summary_blob_digest: string
  payload_digest: string
}

type CheckpointEvents = {
  context_checkpoint_recorded: ContextCheckpoint
  compaction_notice_recorded: CompactionNotice
}

type AppendedCheckpointEvent = {
  id: string
  sessionSequence: number
  txId: number
  branchId: string
  createdAt: number
}

type AppendCheckpoint = (input: {
  run: { id: string; session_id: string }
  kind: keyof CheckpointEvents
  payloadDigest: string
  throughSequence: number
}) => AppendedCheckpointEvent

function buildCheckpointCanonical(payload: ContextCheckpoint): string {
  return canonicalJson({
    coverage: { throughSequence: payload.coverage.throughSequence },
    sourceDigest: payload.sourceDigest,
    summary: payload.summary,
    trigger: payload.trigger
  })
}

function buildNoticeCanonical(payload: CompactionNotice): string {
  return canonicalJson({
    coverage: { throughSequence: payload.coverage.throughSequence },
    message: payload.message,
    reason: payload.reason,
    sourceDigest: payload.sourceDigest
  })
}

const MAX_VERIFIED_CHECKPOINT_CACHE = 64

/** Selects settled history for compaction and verifies every pin against its source. */
class SessionCheckpoints {
  private readonly verifiedCache = new Map<
    string,
    { totalChanges: number; checkpoint: ContextCheckpoint }
  >()

  constructor(
    private readonly database: SessionDatabase,
    private readonly append: AppendCheckpoint,
    private readonly getBlobs?: () => CasBlobStore
  ) {}

  private get blobs(): CasBlobStore {
    return this.getBlobs ? this.getBlobs() : new CasBlobStore(this.database.connection)
  }

  private totalChanges(): number {
    return (
      prepareCached<[], { changes: number }>(
        this.database.connection,
        'SELECT total_changes() AS changes'
      ).get()?.changes ?? -1
    )
  }

  latestId(sessionId: string): string | null {
    const row = prepareCached<[string], { id: string }>(
      this.database.connection,
      `SELECT id FROM context_checkpoints WHERE id IN (${visibleCheckpoints}) ORDER BY session_sequence DESC LIMIT 1`
    ).get(sessionId)
    return row?.id ?? null
  }

  latest(sessionId: string): ContextCheckpoint | undefined {
    const id = this.latestId(sessionId)
    return id ? this.getCheckpoint(id, sessionId) : undefined
  }

  forTurn(turnId: string): ContextCheckpoint | undefined {
    const row = prepareCached<[string], { session_id: string; checkpoint_event_id: string | null }>(
      this.database.connection,
      'SELECT session_id, checkpoint_event_id FROM turns WHERE id = ?'
    ).get(turnId)
    // An unpinned turn replays in full; a non-null pin delegates to getCheckpoint,
    // where a missing, corrupt, or stale checkpoint fails loudly.
    if (!row) throw new Error('Turn does not exist.')
    if (row.checkpoint_event_id === null) return undefined
    return this.getCheckpoint(row.checkpoint_event_id, row.session_id)
  }

  forCheckpointId(id: string | null, sessionId: string): ContextCheckpoint | undefined {
    if (id === null) return undefined
    return this.getCheckpoint(id, sessionId)
  }

  private getCheckpoint(id: string, sessionId: string): ContextCheckpoint {
    const currentChanges = this.totalChanges()
    const cacheKey = `${sessionId}\0${id}`
    const cached = this.verifiedCache.get(cacheKey)
    if (cached && currentChanges >= 0 && cached.totalChanges === currentChanges) {
      return cached.checkpoint
    }

    const row = prepareCached<[string, string], StoredCheckpointRow>(
      this.database.connection,
      `SELECT id, branch_id, through_sequence, source_digest, trigger, summary_blob_digest, payload_digest
       FROM context_checkpoints
       WHERE id = ? AND session_id = ?`
    ).get(id, sessionId)
    if (!row) throw new Error('Pinned context checkpoint does not exist.')

    const summary = readVerifiedBlob(this.blobs, row.summary_blob_digest)
    const candidate = {
      coverage: { throughSequence: row.through_sequence },
      sourceDigest: row.source_digest,
      summary,
      trigger: row.trigger
    }
    assertDigestMatches(canonicalJson(candidate), row.payload_digest)
    const checkpoint = ContextCheckpointSchema.parse(candidate)
    if (
      sourceDigest(this.readSource(sessionId, checkpoint.coverage.throughSequence)) !==
      checkpoint.sourceDigest
    )
      throw new Error('Context checkpoint source digest does not match its covered history.')
    this.assertCheckpointBoundary(sessionId, checkpoint.coverage.throughSequence)

    if (currentChanges >= 0) {
      if (this.verifiedCache.size >= MAX_VERIFIED_CHECKPOINT_CACHE) {
        const oldestKey = this.verifiedCache.keys().next().value
        if (oldestKey !== undefined) this.verifiedCache.delete(oldestKey)
      }
      this.verifiedCache.set(cacheKey, { totalChanges: currentChanges, checkpoint })
    }
    return checkpoint
  }

  capture(sessionId: string, beforeSequence = Number.MAX_SAFE_INTEGER) {
    const checkpoint = this.latest(sessionId)
    const boundaries = prepareCached<[string, number, number], { session_sequence: number }>(
      this.database.connection,
      `SELECT session_sequence
       FROM session_nodes
       WHERE id IN (${visibleNodes})
         AND kind = 'run_completed'
         AND session_sequence < ?
         AND session_sequence >= ?
       ORDER BY session_sequence DESC`
    ).all(sessionId, beforeSequence, checkpoint?.coverage.throughSequence ?? 0)
    for (const { session_sequence: throughSequence } of boundaries) {
      try {
        this.assertCheckpointBoundary(sessionId, throughSequence)
      } catch (error) {
        if (!(error instanceof CheckpointBoundaryRejected)) throw error
        continue
      }
      const events = this.readSource(sessionId, throughSequence)
      return { checkpoint, throughSequence, events, sourceDigest: sourceDigest(events) }
    }
    return null
  }

  private readSource(sessionId: string, throughSequence: number): CompactionNodeRow[] {
    const rows = prepareCached<[string, number], CompactionNodeRow>(
      this.database.connection,
      `SELECT id, run_id, session_sequence, kind, payload_blob_digest, payload_digest
       FROM session_nodes
       WHERE id IN (${visibleNodes})
         AND session_sequence <= ?
         AND kind NOT IN ('context_checkpoint_recorded', 'compaction_notice_recorded')
       ORDER BY session_sequence`
    ).all(sessionId, throughSequence)
    const blobs = this.blobs
    for (const row of rows) {
      if (row.payload_blob_digest !== null) {
        readVerifiedBlob(blobs, row.payload_blob_digest)
      }
    }
    return rows
  }

  private assertCheckpointBoundary(
    sessionId: string,
    throughSequence: number
  ): { id: string; session_id: string } {
    const run = prepareCached<[string, number], { id: string; session_id: string }>(
      this.database.connection,
      `SELECT r.id, r.session_id
       FROM runs r
       JOIN session_nodes n ON n.run_id = r.id AND n.session_sequence = r.terminal_seq
       WHERE n.id IN (${visibleNodes})
         AND r.terminal_seq = ?
         AND r.status = 'completed'
         AND n.kind = 'run_completed'`
    ).get(sessionId, throughSequence)
    if (!run)
      throw new CheckpointBoundaryRejected(
        'Checkpoint coverage must end at an accepted turn boundary.'
      )
    const unsafe = prepareCached<[string, number, number], { id: string }>(
      this.database.connection,
      `SELECT n.id
       FROM session_nodes n
       JOIN runs r ON r.id = n.run_id
       WHERE n.id IN (${visibleNodes})
         AND n.session_sequence <= ?
         AND (
           r.status = 'cancelled'
           OR NOT EXISTS (
             SELECT 1
             FROM runs accepted
             WHERE accepted.turn_id = r.turn_id
               AND accepted.status = 'completed'
               AND accepted.terminal_seq IS NOT NULL
               AND accepted.terminal_seq <= ?
           )
         )
       LIMIT 1`
    ).get(sessionId, throughSequence, throughSequence)
    if (unsafe)
      throw new CheckpointBoundaryRejected(
        'Checkpoint boundary includes an unsettled or cancelled turn.'
      )
    return run
  }

  recordNotice(sessionId: string, payload: CompactionNotice): string {
    const run = this.assertCheckpointBoundary(sessionId, payload.coverage.throughSequence)
    const payloadDigest = digest(buildNoticeCanonical(payload))
    const appended = this.append({
      run,
      kind: 'compaction_notice_recorded',
      payloadDigest,
      throughSequence: payload.coverage.throughSequence
    })
    prepareCached<
      [
        string,
        string,
        string,
        string,
        number,
        number,
        string,
        string,
        string,
        string,
        number,
        number
      ]
    >(
      this.database.connection,
      `INSERT INTO compaction_notices (
         id, session_id, branch_id, run_id, session_sequence, through_sequence,
         source_digest, reason, message, payload_digest, created_tx, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      appended.id,
      run.session_id,
      appended.branchId,
      run.id,
      appended.sessionSequence,
      payload.coverage.throughSequence,
      payload.sourceDigest,
      payload.reason,
      payload.message,
      payloadDigest,
      appended.txId,
      appended.createdAt
    )
    return appended.id
  }

  accept(sessionId: string, payload: ContextCheckpoint): string {
    const throughSequence = payload.coverage.throughSequence
    const run = this.assertCheckpointBoundary(sessionId, throughSequence)
    // A summary can arrive long after capture. Re-read under the caller's write transaction.
    if (sourceDigest(this.readSource(sessionId, throughSequence)) !== payload.sourceDigest)
      throw new Error('Checkpoint source digest no longer matches the captured history.')

    const activeBranch =
      prepareCached<[string], { active_branch_id: string }>(
        this.database.connection,
        'SELECT active_branch_id FROM sessions WHERE id = ?'
      ).get(run.session_id)?.active_branch_id ?? 'main'
    const existing = prepareCached<[string, string, number], { id: string }>(
      this.database.connection,
      `SELECT id
       FROM context_checkpoints
       WHERE session_id = ? AND branch_id = ? AND through_sequence = ?`
    ).get(run.session_id, activeBranch, throughSequence)
    const canonicalPayload = buildCheckpointCanonical(payload)
    if (existing) {
      const stored = this.getCheckpoint(existing.id, run.session_id)
      if (buildCheckpointCanonical(stored) === canonicalPayload) return existing.id
      throw new Error(
        'A context checkpoint already exists at this coverage boundary with different content.'
      )
    }

    const payloadDigest = digest(canonicalPayload)
    const appended = this.append({
      run,
      kind: 'context_checkpoint_recorded',
      payloadDigest,
      throughSequence
    })
    const summaryBlob = this.blobs.putText(payload.summary, {
      encoding: 'utf-8',
      txId: appended.txId,
      now: appended.createdAt
    })
    prepareCached<
      [
        string,
        string,
        string,
        string,
        number,
        number,
        string,
        string,
        string,
        string,
        number,
        number
      ]
    >(
      this.database.connection,
      `INSERT INTO context_checkpoints (
         id, session_id, branch_id, run_id, session_sequence, through_sequence,
         source_digest, trigger, summary_blob_digest, pinned_slots_json,
         payload_digest, created_tx, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
    ).run(
      appended.id,
      run.session_id,
      appended.branchId,
      run.id,
      appended.sessionSequence,
      throughSequence,
      payload.sourceDigest,
      payload.trigger,
      summaryBlob.digest,
      payloadDigest,
      appended.txId,
      appended.createdAt
    )
    return appended.id
  }
}

function sourceDigest(events: CompactionNodeRow[]): string {
  return digest(
    canonicalJson(
      events.map((row) => ({
        session_sequence: row.session_sequence,
        kind: row.kind,
        payload_digest: row.payload_digest
      }))
    )
  )
}

export type {
  AppendCheckpoint,
  AppendedCheckpointEvent,
  CheckpointEvents,
  CompactionNotice,
  ContextCheckpoint
}
export { CompactionNoticeSchema, ContextCheckpointSchema, SessionCheckpoints }
