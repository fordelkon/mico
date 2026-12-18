import { canonicalJson } from '@main/data/canonical-json'
import type { SessionDatabase } from '@main/data/sessions/database'
import * as z from 'zod'
import { assertPayloadDigest, digest } from './event-integrity'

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
type CompactionEvent = {
  id: string
  run_id: string
  session_sequence: number
  kind: string
  payload_json: string
  payload_digest: string
}

type CheckpointEvents = {
  context_checkpoint_recorded: ContextCheckpoint
  compaction_notice_recorded: CompactionNotice
}

type AppendCheckpoint = <K extends keyof CheckpointEvents>(
  run: { id: string; session_id: string },
  kind: K,
  payload: CheckpointEvents[K]
) => string

/** Selects settled history for compaction and verifies every pin against its source. */
class SessionCheckpoints {
  constructor(
    private readonly database: SessionDatabase,
    private readonly append: AppendCheckpoint
  ) {}

  latestId(sessionId: string): string | null {
    // SAFETY: the fixed SELECT returns only a schema-owned event identity.
    const row = this.database.connection
      .prepare(
        "SELECT id FROM runtime_events WHERE session_id = ? AND kind = 'context_checkpoint_recorded' ORDER BY session_sequence DESC LIMIT 1"
      )
      .get(sessionId) as { id: string } | undefined
    return row?.id ?? null
  }

  latest(sessionId: string): ContextCheckpoint | undefined {
    const id = this.latestId(sessionId)
    return id ? this.getCheckpoint(id, sessionId) : undefined
  }

  forTurn(turnId: string): ContextCheckpoint | undefined {
    // SAFETY: the fixed query selects only the declared turn columns.
    const row = this.database.connection
      .prepare('SELECT session_id, checkpoint_event_id FROM turns WHERE id = ?')
      .get(turnId) as { session_id: string; checkpoint_event_id: string | null } | undefined
    // An unpinned turn replays in full; a non-null pin delegates to getCheckpoint,
    // where a missing, corrupt, or stale checkpoint fails loudly.
    if (!row) throw new Error('Turn does not exist.')
    if (row.checkpoint_event_id === null) return undefined
    return this.getCheckpoint(row.checkpoint_event_id, row.session_id)
  }

  private getCheckpoint(id: string, sessionId: string): ContextCheckpoint {
    // SAFETY: the query selects schema-owned payload columns only.
    const row = this.database.connection
      .prepare(
        "SELECT payload_json, payload_digest FROM runtime_events WHERE id = ? AND session_id = ? AND kind = 'context_checkpoint_recorded'"
      )
      .get(id, sessionId) as { payload_json: string; payload_digest: string } | undefined
    if (!row) throw new Error('Pinned context checkpoint does not exist.')
    assertPayloadDigest(row)
    const checkpoint = ContextCheckpointSchema.parse(JSON.parse(row.payload_json))
    if (
      sourceDigest(this.readSource(sessionId, checkpoint.coverage.throughSequence)) !==
      checkpoint.sourceDigest
    )
      throw new Error('Context checkpoint source digest does not match its covered history.')
    this.assertCheckpointBoundary(sessionId, checkpoint.coverage.throughSequence)
    return checkpoint
  }

  capture(sessionId: string, beforeSequence = Number.MAX_SAFE_INTEGER) {
    const checkpoint = this.latest(sessionId)
    // SAFETY: the query selects only the session sequence of completed runs.
    const boundaries = this.database.connection
      .prepare(
        "SELECT session_sequence FROM runtime_events WHERE session_id = ? AND kind = 'run_completed' AND session_sequence < ? AND session_sequence >= ? ORDER BY session_sequence DESC"
      )
      .all(sessionId, beforeSequence, checkpoint?.coverage.throughSequence ?? 0) as Array<{
      session_sequence: number
    }>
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

  private readSource(sessionId: string, throughSequence: number): CompactionEvent[] {
    // SAFETY: the fixed SELECT returns the declared event columns.
    const rows = this.database.connection
      .prepare(
        "SELECT id, run_id, session_sequence, kind, payload_json, payload_digest FROM runtime_events WHERE session_id = ? AND session_sequence <= ? AND kind NOT IN ('context_checkpoint_recorded', 'compaction_notice_recorded') ORDER BY session_sequence"
      )
      .all(sessionId, throughSequence) as CompactionEvent[]
    for (const row of rows) assertPayloadDigest(row)
    return rows
  }

  private assertCheckpointBoundary(
    sessionId: string,
    throughSequence: number
  ): { id: string; session_id: string } {
    // SAFETY: the query selects only the identity of a completed run.
    const run = this.database.connection
      .prepare(
        "SELECT runs.id, runs.session_id FROM runtime_events e JOIN runs ON runs.id = e.run_id WHERE e.session_id = ? AND e.session_sequence = ? AND e.kind = 'run_completed' AND runs.status = 'completed'"
      )
      .get(sessionId, throughSequence) as { id: string; session_id: string } | undefined
    if (!run)
      throw new CheckpointBoundaryRejected(
        'Checkpoint coverage must end at an accepted turn boundary.'
      )
    const unsafe = this.database.connection
      .prepare(
        `SELECT e.id FROM runtime_events e JOIN runs ON runs.id = e.run_id
       WHERE e.session_id = ? AND e.session_sequence <= ? AND
       (runs.status = 'cancelled' OR NOT EXISTS (
         SELECT 1 FROM runtime_events terminal JOIN runs accepted ON accepted.id = terminal.run_id
         WHERE accepted.turn_id = runs.turn_id AND terminal.kind = 'run_completed'
         AND terminal.session_sequence <= ?)) LIMIT 1`
      )
      .get(sessionId, throughSequence, throughSequence)
    if (unsafe)
      throw new CheckpointBoundaryRejected(
        'Checkpoint boundary includes an unsettled or cancelled turn.'
      )
    return run
  }

  recordNotice(sessionId: string, payload: CompactionNotice): string {
    const run = this.assertCheckpointBoundary(sessionId, payload.coverage.throughSequence)
    return this.append(run, 'compaction_notice_recorded', payload)
  }

  accept(sessionId: string, payload: ContextCheckpoint): string {
    const throughSequence = payload.coverage.throughSequence
    const run = this.assertCheckpointBoundary(sessionId, throughSequence)
    // A summary can arrive long after capture. Re-read under the caller's write transaction.
    if (sourceDigest(this.readSource(sessionId, throughSequence)) !== payload.sourceDigest)
      throw new Error('Checkpoint source digest no longer matches the captured history.')
    // SAFETY: the fixed SELECT returns stored checkpoint identity and payload columns.
    const existing = this.database.connection
      .prepare(
        "SELECT id, payload_json, payload_digest FROM runtime_events WHERE session_id = ? AND kind = 'context_checkpoint_recorded' AND json_extract(payload_json, '$.coverage.throughSequence') = ?"
      )
      .get(run.session_id, payload.coverage.throughSequence) as
      | { id: string; payload_json: string; payload_digest: string }
      | undefined
    if (existing) {
      this.getCheckpoint(existing.id, run.session_id)
      if (existing.payload_json === canonicalJson(payload)) return existing.id
      throw new Error(
        'A context checkpoint already exists at this coverage boundary with different content.'
      )
    }
    return this.append(run, 'context_checkpoint_recorded', payload)
  }
}

function sourceDigest(events: CompactionEvent[]): string {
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

export type { CheckpointEvents, CompactionNotice, ContextCheckpoint }
export { CompactionNoticeSchema, ContextCheckpointSchema, SessionCheckpoints }
