import type Database from 'better-sqlite3'

import { prepareCached } from './sqlite-database'

type MvccTxInput = {
  sessionId?: string | null
  actor: string
  op: string
  now?: number
}

type SessionLeaseKind = 'run' | 'compaction' | 'delete'

type SessionLeaseRecord = {
  sessionId: string
  leaseKind: SessionLeaseKind
  ownerId: string
  leaseEpoch: number
  acquiredAt: number
  expiresAt: number
}

type AcquireSessionLeaseInput = {
  sessionId: string
  leaseKind: SessionLeaseKind
  ownerId: string
  ttlMs: number
  now: number
}

type RenewSessionLeaseInput = {
  sessionId: string
  leaseKind: SessionLeaseKind
  ownerId: string
  leaseEpoch: number
  ttlMs: number
  now: number
}

type ReleaseSessionLeaseInput = {
  sessionId: string
  leaseKind: SessionLeaseKind
  ownerId?: string
  leaseEpoch?: number
}

type LeaseRow = {
  session_id: string
  lease_kind: SessionLeaseKind
  owner_id: string
  lease_epoch: number
  acquired_at: number
  expires_at: number
}

function toLeaseRecord(row: LeaseRow): SessionLeaseRecord {
  return {
    sessionId: row.session_id,
    leaseKind: row.lease_kind,
    ownerId: row.owner_id,
    leaseEpoch: row.lease_epoch,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at
  }
}

/**
 * Mints strictly monotonic MVCC transaction watermarks in `mvcc_tx`.
 * Every durable state mutation acquires a `tx_id` so projections, leases,
 * and audit entries share a single total order.
 */
function beginTx(db: Database.Database, input: MvccTxInput): number {
  const createdAt = input.now ?? Date.now()
  const result = prepareCached<[string | null, string, string, number]>(
    db,
    'INSERT INTO mvcc_tx (session_id, actor, op, created_at) VALUES (?, ?, ?, ?)'
  ).run(input.sessionId ?? null, input.actor, input.op, createdAt)
  return Number(result.lastInsertRowid)
}

/** Returns the current MVCC watermark (`MAX(tx_id)`), or `0` when no transactions exist. */
function currentTx(db: Database.Database): number {
  const row = prepareCached<[], { tx_id: number }>(
    db,
    'SELECT COALESCE(MAX(tx_id), 0) AS tx_id FROM mvcc_tx'
  ).get()
  return row ? row.tx_id : 0
}

/**
 * Object facade over the MVCC clock functions for callers that prefer instance
 * or static invocation.
 */
class MvccClock {
  static beginTx(db: Database.Database, input: MvccTxInput): number {
    return beginTx(db, input)
  }

  static currentTx(db: Database.Database): number {
    return currentTx(db)
  }

  beginTx(db: Database.Database, input: MvccTxInput): number {
    return beginTx(db, input)
  }

  currentTx(db: Database.Database): number {
    return currentTx(db)
  }
}

/**
 * Durable per-session lease coordinator backed by `session_leases`.
 *
 * Replaces process-local mutex sets with crash-tolerant, TTL-bounded leases
 * and strictly monotonic fencing epochs minted from `mvcc_tx`.
 */
class SessionLeaseManager {
  constructor(private readonly db: Database.Database) {}

  /**
   * Acquires `(sessionId, leaseKind)` if no unexpired lease exists.
   * Expired leases are atomically superseded with a strictly higher `leaseEpoch`.
   * Returns `null` when an unexpired lease is currently held.
   */
  acquire(input: AcquireSessionLeaseInput): SessionLeaseRecord | null {
    const ttlMs = Math.max(1, Math.trunc(input.ttlMs))
    const runAcquire = this.db.transaction((): SessionLeaseRecord | null => {
      const existing = prepareCached<[string, SessionLeaseKind], LeaseRow>(
        this.db,
        'SELECT session_id, lease_kind, owner_id, lease_epoch, acquired_at, expires_at FROM session_leases WHERE session_id = ? AND lease_kind = ?'
      ).get(input.sessionId, input.leaseKind)
      if (existing && existing.expires_at > input.now) return null

      const leaseEpoch = beginTx(this.db, {
        sessionId: input.sessionId,
        actor: input.ownerId,
        op: `lease_acquire:${input.leaseKind}`,
        now: input.now
      })
      const expiresAt = input.now + ttlMs
      prepareCached<[string, SessionLeaseKind, string, number, number, number]>(
        this.db,
        `INSERT INTO session_leases (session_id, lease_kind, owner_id, lease_epoch, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, lease_kind) DO UPDATE SET
           owner_id = excluded.owner_id,
           lease_epoch = excluded.lease_epoch,
           acquired_at = excluded.acquired_at,
           expires_at = excluded.expires_at`
      ).run(input.sessionId, input.leaseKind, input.ownerId, leaseEpoch, input.now, expiresAt)

      return {
        sessionId: input.sessionId,
        leaseKind: input.leaseKind,
        ownerId: input.ownerId,
        leaseEpoch,
        acquiredAt: input.now,
        expiresAt
      }
    })
    return runAcquire()
  }

  acquireOrThrow(input: AcquireSessionLeaseInput, conflictMessage?: string): SessionLeaseRecord {
    const acquired = this.acquire(input)
    if (!acquired) {
      throw new Error(
        conflictMessage ??
          `Session lease "${input.leaseKind}" is already held for session "${input.sessionId}".`
      )
    }
    return acquired
  }

  /**
   * Renews a held lease only if `ownerId` and `leaseEpoch` still match and the lease has not
   * been fenced by a newer epoch. Returns `null` if fenced or absent.
   */
  renew(input: RenewSessionLeaseInput): SessionLeaseRecord | null {
    const ttlMs = Math.max(1, Math.trunc(input.ttlMs))
    const expiresAt = input.now + ttlMs
    const result = prepareCached<[number, string, SessionLeaseKind, string, number]>(
      this.db,
      `UPDATE session_leases
       SET expires_at = ?
       WHERE session_id = ? AND lease_kind = ? AND owner_id = ? AND lease_epoch = ?`
    ).run(expiresAt, input.sessionId, input.leaseKind, input.ownerId, input.leaseEpoch)
    if (!result.changes) return null
    const row = prepareCached<[string, SessionLeaseKind], LeaseRow>(
      this.db,
      'SELECT session_id, lease_kind, owner_id, lease_epoch, acquired_at, expires_at FROM session_leases WHERE session_id = ? AND lease_kind = ?'
    ).get(input.sessionId, input.leaseKind)
    return row ? toLeaseRecord(row) : null
  }

  /**
   * Releases a lease. When `ownerId` or `leaseEpoch` are specified, release is fenced so
   * a stale holder can never drop a successor's lease.
   */
  release(input: ReleaseSessionLeaseInput): boolean {
    const conditions = ['session_id = ?', 'lease_kind = ?']
    const params: Array<string | number> = [input.sessionId, input.leaseKind]
    if (input.ownerId !== undefined) {
      conditions.push('owner_id = ?')
      params.push(input.ownerId)
    }
    if (input.leaseEpoch !== undefined) {
      conditions.push('lease_epoch = ?')
      params.push(input.leaseEpoch)
    }
    const result = prepareCached<Array<string | number>>(
      this.db,
      `DELETE FROM session_leases WHERE ${conditions.join(' AND ')}`
    ).run(...params)
    return result.changes > 0
  }

  getActive(
    sessionId: string,
    leaseKind: SessionLeaseKind,
    now: number
  ): SessionLeaseRecord | null {
    const row = prepareCached<[string, SessionLeaseKind, number], LeaseRow>(
      this.db,
      `SELECT session_id, lease_kind, owner_id, lease_epoch, acquired_at, expires_at
       FROM session_leases
       WHERE session_id = ? AND lease_kind = ? AND expires_at > ?`
    ).get(sessionId, leaseKind, now)
    return row ? toLeaseRecord(row) : null
  }

  isHeld(sessionId: string, leaseKind: SessionLeaseKind, now: number): boolean {
    return this.getActive(sessionId, leaseKind, now) !== null
  }

  /**
   * Verifies that the caller still owns the active fencing epoch for `(sessionId, leaseKind)`.
   * Throws when the lease is missing, superseded by a higher epoch, or expired.
   */
  assertFencing(
    sessionId: string,
    leaseKind: SessionLeaseKind,
    leaseEpoch: number,
    now?: number
  ): SessionLeaseRecord {
    const row = prepareCached<[string, SessionLeaseKind], LeaseRow>(
      this.db,
      `SELECT session_id, lease_kind, owner_id, lease_epoch, acquired_at, expires_at
       FROM session_leases
       WHERE session_id = ? AND lease_kind = ?`
    ).get(sessionId, leaseKind)
    if (!row) {
      throw new Error(`Session lease "${leaseKind}" is no longer held for session "${sessionId}".`)
    }
    if (row.lease_epoch !== leaseEpoch) {
      throw new Error(
        `Session lease "${leaseKind}" was fenced (expected epoch ${leaseEpoch}, current epoch ${row.lease_epoch}).`
      )
    }
    if (now !== undefined && row.expires_at <= now) {
      throw new Error(`Session lease "${leaseKind}" expired at ${row.expires_at}.`)
    }
    return toLeaseRecord(row)
  }

  /** Deletes all expired lease rows and returns the number removed. */
  purgeExpired(now: number): number {
    const result = prepareCached<[number]>(
      this.db,
      'DELETE FROM session_leases WHERE expires_at <= ?'
    ).run(now)
    return result.changes
  }
}

export { MvccClock, SessionLeaseManager, beginTx, currentTx }
export type {
  AcquireSessionLeaseInput,
  MvccTxInput,
  ReleaseSessionLeaseInput,
  RenewSessionLeaseInput,
  SessionLeaseKind,
  SessionLeaseRecord
}
