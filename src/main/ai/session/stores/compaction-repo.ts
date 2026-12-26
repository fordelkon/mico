import {
  type SessionLeaseKind,
  SessionLeaseManager,
  type SessionLeaseRecord
} from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import {
  type CompactionNotice,
  CompactionNoticeSchema,
  ContextCheckpointSchema
} from '../journal/checkpoints'
import type { SessionEventLog } from '../journal/event-log'
import { getSessionReplay } from '../journal/replay'
import type { SessionToolJournal } from '../journal/tool-journal'
import type { SessionRuns } from '../runs'
import type { SessionRow } from './session-crud-repo'

const DEFAULT_COMPACTION_LEASE_TTL_MS = 5 * 60_000

type AcceptContextCheckpointInput = {
  sessionId: string
  summary: string
  coverage: { throughSequence: number }
  sourceDigest: string
  trigger?: 'manual' | 'auto'
}

type RecordCompactionNoticeInput = {
  sessionId: string
  coverage: { throughSequence: number }
  sourceDigest: string
  reason: CompactionNotice['reason']
  message: string
}

interface CompactionRepoDependencies {
  readonly database: SessionDatabase
  readonly now: () => number
  readonly ownerId: string
  readonly compactionLeaseTtlMs: number
  readonly eventLog: SessionEventLog
  readonly journal: SessionToolJournal
  readonly runs: SessionRuns
  readonly findSession: (sessionId: string) => SessionRow
}

/** Owns fenced compaction leases, compaction source capture, checkpoints, and notices. */
class CompactionRepo {
  /**
   * Local fencing-epoch tokens for compaction leases acquired by this store instance.
   * Authoritative lock state lives durably in `session_leases` so concurrent instances,
   * restarts, and TTL takeovers fence stale writers cleanly.
   */
  private readonly compactionLeaseEpochs = new Map<string, number>()

  constructor(private readonly deps: CompactionRepoDependencies) {}

  private get leases(): SessionLeaseManager {
    return new SessionLeaseManager(this.deps.database.connection)
  }

  clearLeaseEpoch(sessionId: string): void {
    this.compactionLeaseEpochs.delete(sessionId)
  }

  hasUnsettledToolOutcomes(sessionId: string): boolean {
    this.deps.findSession(sessionId)
    const row = this.deps.database.connection
      .prepare<[string], { found: number }>(
        `SELECT 1 AS found
         FROM tool_ledger
         WHERE session_id = ?
           AND state IN ('accepted', 'started', 'unknown_pending_reconcile')
         LIMIT 1`
      )
      .get(sessionId)
    return row !== undefined
  }

  getActiveLease(sessionId: string, leaseKind: SessionLeaseKind): SessionLeaseRecord | null {
    this.deps.findSession(sessionId)
    return this.leases.getActive(sessionId, leaseKind, this.deps.now())
  }

  renewCompactionLease(sessionId: string): SessionLeaseRecord | null {
    this.deps.findSession(sessionId)
    const leaseEpoch = this.compactionLeaseEpochs.get(sessionId)
    if (leaseEpoch === undefined) return null
    return this.leases.renew({
      sessionId,
      leaseKind: 'compaction',
      ownerId: this.deps.ownerId,
      leaseEpoch,
      ttlMs: this.deps.compactionLeaseTtlMs,
      now: this.deps.now()
    })
  }

  assertNoCompaction(sessionId: string): void {
    if (this.leases.isHeld(sessionId, 'compaction', this.deps.now()))
      throw new Error(
        'A summary is running for this session. Wait for it to finish or cancel it before sending.'
      )
  }

  getLatestCheckpointCoverage(sessionId: string): number {
    this.deps.findSession(sessionId)
    return this.deps.eventLog.checkpoints.latest(sessionId)?.coverage.throughSequence ?? 0
  }

  getCompactionSource(sessionId: string, options?: { beforeSequence: number }) {
    this.deps.findSession(sessionId)
    const captured = this.deps.eventLog.checkpoints.capture(sessionId, options?.beforeSequence)
    if (!captured) return null
    const { checkpoint, ...source } = captured
    // Compaction reuses the verified latest pin. Retries keep the original turn's pin.
    const { messages } = getSessionReplay(
      this.deps.database,
      this.deps.eventLog,
      this.deps.journal,
      {
        sessionId,
        throughSequence: source.throughSequence,
        checkpoint
      }
    )
    return { ...source, messages }
  }

  /** Acquires the durable per-session summary lease before any asynchronous provider work. */
  beginCompaction(sessionId: string): void {
    this.deps.database.transaction(() => {
      this.deps.findSession(sessionId)
      this.deps.runs.assertIdle(sessionId)
      const lease = this.leases.acquireOrThrow(
        {
          sessionId,
          leaseKind: 'compaction',
          ownerId: this.deps.ownerId,
          ttlMs: this.deps.compactionLeaseTtlMs,
          now: this.deps.now()
        },
        'A summary is already running for this session.'
      )
      this.compactionLeaseEpochs.set(sessionId, lease.leaseEpoch)
    })
  }

  /**
   * Acquires the durable compaction lease while a turn run is active (`CompactionTurnAdmission.tla`),
   * blocking concurrent manual compaction and deletion while verifying no tool outcomes are unknown.
   */
  beginMidTurnCompaction(sessionId: string): void {
    this.deps.database.transaction(() => {
      this.deps.findSession(sessionId)
      if (this.hasUnsettledToolOutcomes(sessionId)) {
        throw new Error('Mid-turn compaction cannot start while tool outcomes are unsettled.')
      }
      const lease = this.leases.acquireOrThrow(
        {
          sessionId,
          leaseKind: 'compaction',
          ownerId: this.deps.ownerId,
          ttlMs: this.deps.compactionLeaseTtlMs,
          now: this.deps.now()
        },
        'A summary is already running for this session.'
      )
      this.compactionLeaseEpochs.set(sessionId, lease.leaseEpoch)
    })
  }

  acceptContextCheckpoint(input: AcceptContextCheckpointInput): { checkpointEventId: string } {
    const payload = ContextCheckpointSchema.parse({
      trigger: input.trigger ?? 'manual',
      summary: input.summary,
      coverage: input.coverage,
      sourceDigest: input.sourceDigest
    })
    return this.deps.database.transaction(() => {
      this.deps.findSession(input.sessionId)
      this.deps.runs.assertIdle(input.sessionId)
      this.assertCompactionFencing(input.sessionId)
      const recovery = this.deps.runs.getRecovery(input.sessionId)
      if (recovery && !recovery.canRetry && recovery.retryVia !== 'goals')
        throw new Error(recovery.blockedReason)
      return { checkpointEventId: this.deps.eventLog.checkpoints.accept(input.sessionId, payload) }
    })
  }

  /**
   * Commits a durable checkpoint at a settled completed-turn boundary during an active turn,
   * asserting compaction lease fencing and zero unknown/unsettled tool outcomes.
   */
  acceptMidTurnContextCheckpoint(input: AcceptContextCheckpointInput): {
    checkpointEventId: string
  } {
    const payload = ContextCheckpointSchema.parse({
      trigger: input.trigger ?? 'auto',
      summary: input.summary,
      coverage: input.coverage,
      sourceDigest: input.sourceDigest
    })
    return this.deps.database.transaction(() => {
      this.deps.findSession(input.sessionId)
      if (this.hasUnsettledToolOutcomes(input.sessionId)) {
        throw new Error('Mid-turn checkpoint cannot commit while tool outcomes are unsettled.')
      }
      this.assertCompactionFencing(input.sessionId)
      return { checkpointEventId: this.deps.eventLog.checkpoints.accept(input.sessionId, payload) }
    })
  }

  /** Releases this instance's fenced summary lease; safe to call when nothing is held or closed. */
  endCompaction(sessionId: string): void {
    const leaseEpoch = this.compactionLeaseEpochs.get(sessionId)
    this.compactionLeaseEpochs.delete(sessionId)
    if (!this.deps.database.isOpen) return
    this.leases.release({
      sessionId,
      leaseKind: 'compaction',
      ownerId: this.deps.ownerId,
      leaseEpoch
    })
  }

  /** Records a durable outcome on the captured terminal run; storage errors propagate. */
  recordCompactionNotice(input: RecordCompactionNoticeInput): { noticeEventId: string } {
    const payload = CompactionNoticeSchema.parse({
      reason: input.reason,
      message: input.message,
      coverage: input.coverage,
      sourceDigest: input.sourceDigest
    })
    return this.deps.database.transaction(() => {
      this.deps.findSession(input.sessionId)
      return {
        noticeEventId: this.deps.eventLog.checkpoints.recordNotice(input.sessionId, payload)
      }
    })
  }

  private assertCompactionFencing(sessionId: string): void {
    const now = this.deps.now()
    const heldEpoch = this.compactionLeaseEpochs.get(sessionId)
    if (heldEpoch !== undefined) {
      this.leases.assertFencing(sessionId, 'compaction', heldEpoch, now)
    } else {
      const activeLease = this.leases.getActive(sessionId, 'compaction', now)
      if (activeLease && activeLease.ownerId !== this.deps.ownerId) {
        throw new Error('A summary is already running for this session.')
      }
    }
  }
}

export type {
  AcceptContextCheckpointInput,
  CompactionRepoDependencies,
  RecordCompactionNoticeInput
}
export { CompactionRepo, DEFAULT_COMPACTION_LEASE_TTL_MS }
