import { afterEach, describe, expect, it } from 'vitest'

import { MvccClock, SessionLeaseManager, beginTx, currentTx } from './mvcc'
import { SessionDatabase } from './sessions/database'

const databases: SessionDatabase[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

async function openSessionDb(): Promise<SessionDatabase> {
  const database = new SessionDatabase({ getUserDataPath: () => ':memory:' })
  await database.initialize()
  databases.push(database)
  return database
}

function seedSession(database: SessionDatabase, id = 'session-1'): void {
  database.connection
    .prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
    )
    .run(id, 'Test session')
}

describe('MVCC clock and session leases', () => {
  it('user records transactions when mutating state, then MvccClock mints strictly monotonic watermarks', async () => {
    const database = await openSessionDb()
    const db = database.connection
    const clock = new MvccClock()

    const baseline = currentTx(db)
    const tx1 = beginTx(db, { sessionId: 'session-1', actor: 'user', op: 'create', now: 100 })
    const tx2 = clock.beginTx(db, {
      sessionId: 'session-1',
      actor: 'runtime',
      op: 'step',
      now: 101
    })
    const tx3 = MvccClock.beginTx(db, { actor: 'system', op: 'gc', now: 102 })

    expect(tx1).toBeGreaterThan(baseline)
    expect(tx2).toBeGreaterThan(tx1)
    expect(tx3).toBeGreaterThan(tx2)
    expect(clock.currentTx(db)).toBe(tx3)
    expect(MvccClock.currentTx(db)).toBe(tx3)
  })

  it('user reacquires a lease when it expires, then the same owner cannot reuse the previous epoch', async () => {
    const database = await openSessionDb()
    seedSession(database)
    const leases = new SessionLeaseManager(database.connection)
    const key = { sessionId: 'session-1', leaseKind: 'compaction', ownerId: 'owner-a' } as const
    const first = leases.acquireOrThrow({ ...key, now: 100, ttlMs: 10 })
    expect(() => leases.assertFencing(key.sessionId, key.leaseKind, first.leaseEpoch, 110)).toThrow(
      /expired/i
    )

    const current = leases.acquireOrThrow({ ...key, now: 110, ttlMs: 10 })
    const stale = { ...key, leaseEpoch: first.leaseEpoch }
    expect(leases.renew({ ...stale, now: 111, ttlMs: 50 })).toBeNull()
    expect(leases.release(stale)).toBe(false)
    expect(leases.getActive(key.sessionId, key.leaseKind, 111)).toEqual(current)
  })

  it('user acquires a session lease when another holder is active, then contention blocks until expiry and fences stale epochs', async () => {
    const database = await openSessionDb()
    seedSession(database, 'session-1')
    const leases = new SessionLeaseManager(database.connection)

    const first = leases.acquire({
      sessionId: 'session-1',
      leaseKind: 'compaction',
      ownerId: 'owner-a',
      ttlMs: 1_000,
      now: 10_000
    })
    expect(first).toMatchObject({
      sessionId: 'session-1',
      leaseKind: 'compaction',
      ownerId: 'owner-a',
      acquiredAt: 10_000,
      expiresAt: 11_000
    })
    if (!first) throw new Error('Expected initial lease.')

    // Active lease blocks competing holders and passes fencing verification for its owner.
    expect(
      leases.acquire({
        sessionId: 'session-1',
        leaseKind: 'compaction',
        ownerId: 'owner-b',
        ttlMs: 1_000,
        now: 10_500
      })
    ).toBeNull()
    expect(leases.isHeld('session-1', 'compaction', 10_500)).toBe(true)
    expect(leases.assertFencing('session-1', 'compaction', first.leaseEpoch, 10_500)).toEqual(first)

    // Renewal extends TTL when owner and epoch match.
    const renewed = leases.renew({
      sessionId: 'session-1',
      leaseKind: 'compaction',
      ownerId: 'owner-a',
      leaseEpoch: first.leaseEpoch,
      ttlMs: 2_000,
      now: 10_800
    })
    expect(renewed?.expiresAt).toBe(12_800)

    // After TTL expiry, owner-b takes over with a strictly higher fencing epoch.
    const takeover = leases.acquire({
      sessionId: 'session-1',
      leaseKind: 'compaction',
      ownerId: 'owner-b',
      ttlMs: 5_000,
      now: 12_800
    })
    expect(takeover).not.toBeNull()
    if (!takeover) throw new Error('Expected takeover lease.')
    expect(takeover.leaseEpoch).toBeGreaterThan(first.leaseEpoch)
    expect(takeover.ownerId).toBe('owner-b')

    // Stale owner-a is fenced from asserting, renewing, or releasing owner-b's lease.
    expect(() => leases.assertFencing('session-1', 'compaction', first.leaseEpoch, 13_000)).toThrow(
      /fenced/i
    )
    expect(
      leases.renew({
        sessionId: 'session-1',
        leaseKind: 'compaction',
        ownerId: 'owner-a',
        leaseEpoch: first.leaseEpoch,
        ttlMs: 2_000,
        now: 13_000
      })
    ).toBeNull()
    expect(
      leases.release({
        sessionId: 'session-1',
        leaseKind: 'compaction',
        ownerId: 'owner-a',
        leaseEpoch: first.leaseEpoch
      })
    ).toBe(false)
    expect(leases.getActive('session-1', 'compaction', 13_000)?.ownerId).toBe('owner-b')

    // Purging after expiry clears stale rows cleanly.
    expect(leases.purgeExpired(17_799)).toBe(0)
    expect(leases.purgeExpired(17_800)).toBe(1)
    expect(leases.isHeld('session-1', 'compaction', 17_800)).toBe(false)
  })
})
