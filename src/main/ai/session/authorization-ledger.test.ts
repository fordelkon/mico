import { afterEach, describe, expect, it } from 'vitest'

import type { SessionDatabase } from '@main/data/sessions/database'
import { AuthorizationLedger } from './authorization-ledger'
import { openSessionDatabase, removeTemporaryPaths } from './test-helpers'

function insertSessionRow(database: SessionDatabase, sessionId: string): void {
  database.connection
    .prepare(
      `INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(sessionId, `Session ${sessionId}`, 1_000, 1_000, 1_000)
}

describe('AuthorizationLedger', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user records authorization decisions when tools run, then the per-session hash chain links and verifies cleanly', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-a')
    insertSessionRow(database, 'session-b')

    let clock = 10_000
    let counter = 0
    const ledger = new AuthorizationLedger({
      database,
      createId: () => `dec-${++counter}`,
      now: () => {
        clock += 100
        return clock
      }
    })

    const first = ledger.recordDecision({
      sessionId: 'session-a',
      toolCallId: 'call-1',
      toolName: 'Bash',
      argsSha256: 'a'.repeat(64),
      decision: 'user_approved',
      reason: 'User approved command.',
      intent: 'standard',
      sandboxMode: 'seatbelt',
      actor: 'user',
      ruleScope: { scope: 'bash_prefix', value: 'pnpm test' }
    })

    const second = ledger.recordDecision({
      sessionId: 'session-a',
      toolCallId: 'call-2',
      toolName: 'Bash',
      argsSha256: 'b'.repeat(64),
      decision: 'user_modified',
      reason: 'User edited command before execution.',
      intent: 'standard',
      sandboxMode: 'seatbelt',
      actor: 'user',
      modifiedArgsSha256: 'c'.repeat(64)
    })

    const otherSession = ledger.recordDecision({
      sessionId: 'session-b',
      toolCallId: 'call-b1',
      toolName: 'Write',
      argsSha256: 'd'.repeat(64),
      decision: 'user_denied',
      reason: 'Denied write.',
      actor: 'user',
      feedback: 'Edit the test file instead.'
    })

    expect(first.prevHash).toBeNull()
    expect(first.entryHash).toMatch(/^[a-f0-9]{64}$/)
    expect(second.prevHash).toBe(first.entryHash)
    expect(second.txId).toBeGreaterThan(first.txId)
    expect(otherSession.prevHash).toBeNull()

    expect(ledger.verifyChain('session-a')).toEqual({ valid: true, count: 2 })
    expect(ledger.verifyChain('session-b')).toEqual({ valid: true, count: 1 })
    expect(ledger.verifyChain('session-empty')).toEqual({ valid: true, count: 0 })

    expect(ledger.listDecisions('session-a')).toHaveLength(2)
    expect(ledger.listDecisions('session-a', 1).map((entry) => entry.id)).toEqual(['dec-1'])
    expect(ledger.listDecisions('session-a')[0]?.ruleScope).toEqual({
      scope: 'bash_prefix',
      value: 'pnpm test'
    })
    expect(ledger.listDecisions('session-b')[0]?.feedback).toBe('Edit the test file instead.')
  })

  it('user discharges an authorization witness when execution settles, then chain stays valid and conflicting replays fail', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-w')

    const ledger = new AuthorizationLedger({
      database,
      createId: () => 'dec-witness',
      now: () => 20_000
    })

    const recorded = ledger.recordDecision({
      sessionId: 'session-w',
      toolCallId: 'call-w1',
      toolName: 'Write',
      argsSha256: '1'.repeat(64),
      decision: 'user_approved',
      reason: 'Approved write.',
      actor: 'user'
    })

    const witness = 'f'.repeat(64)
    const discharged = ledger.dischargeDecision(recorded.id, witness, 25_000)
    expect(discharged?.dischargedAt).toBe(25_000)
    expect(discharged?.witnessDigest).toBe(witness)

    // Re-discharging with identical digest is idempotent; conflicting digest fails closed.
    expect(ledger.dischargeDecision(recorded.id, witness, 30_000)?.dischargedAt).toBe(25_000)
    expect(() => ledger.dischargeDecision(recorded.id, 'e'.repeat(64))).toThrow(
      'already discharged'
    )
    expect(ledger.dischargeDecision('missing-id', witness)).toBeNull()
    expect(ledger.verifyChain('session-w')).toEqual({ valid: true, count: 1 })
  })

  it('user discharges by tool call when authorized or refused, then only authorized decisions receive witnesses', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-tc')
    database.connection
      .prepare(
        `INSERT INTO turns (id, session_id, branch_id, ordinal, user_message_digest, created_tx, created_at)
         VALUES ('turn-1', 'session-tc', 'main', 1, 'd', 1, 1000)`
      )
      .run()
    database.connection
      .prepare(
        `INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, provider_id, model_id, profile_json, profile_digest, started_at)
         VALUES ('run-1', 'session-tc', 'main', 'turn-1', 1, 'req-1', 'running', 'p', 'm', '{}', 'd', 1000)`
      )
      .run()

    const ledger = new AuthorizationLedger({ database, now: () => 20_000 })

    ledger.recordDecision({
      sessionId: 'session-tc',
      runId: 'run-1',
      toolCallId: 'call-ok',
      toolName: 'Bash',
      argsSha256: '1'.repeat(64),
      decision: 'user_approved',
      reason: 'Approved.'
    })
    ledger.recordDecision({
      sessionId: 'session-tc',
      runId: 'run-1',
      toolCallId: 'call-denied',
      toolName: 'Bash',
      argsSha256: '2'.repeat(64),
      decision: 'user_denied',
      reason: 'Denied.'
    })
    // user_modified followed by policy_blocked must NOT discharge (RefusalSafety).
    ledger.recordDecision({
      sessionId: 'session-tc',
      runId: 'run-1',
      toolCallId: 'call-mod-blocked',
      toolName: 'Write',
      argsSha256: '3'.repeat(64),
      decision: 'user_modified',
      reason: 'Modified.'
    })
    ledger.recordDecision({
      sessionId: 'session-tc',
      runId: 'run-1',
      toolCallId: 'call-mod-blocked',
      toolName: 'Write',
      argsSha256: '4'.repeat(64),
      decision: 'policy_blocked',
      reason: 'Modified path escaped workspace.'
    })

    const witness = 'a'.repeat(64)
    const discharged = ledger.dischargeDecisionForToolCall({
      sessionId: 'session-tc',
      runId: 'run-1',
      toolCallId: 'call-ok',
      witnessDigest: witness,
      dischargedAt: 21_000
    })
    expect(discharged?.dischargedAt).toBe(21_000)
    expect(discharged?.witnessDigest).toBe(witness)

    expect(
      ledger.dischargeDecisionForToolCall({
        sessionId: 'session-tc',
        runId: 'run-1',
        toolCallId: 'call-denied',
        witnessDigest: 'b'.repeat(64)
      })
    ).toBeNull()
    expect(
      ledger.dischargeDecisionForToolCall({
        sessionId: 'session-tc',
        runId: 'run-1',
        toolCallId: 'call-mod-blocked',
        witnessDigest: 'c'.repeat(64)
      })
    ).toBeNull()
    expect(ledger.verifyChain('session-tc')).toEqual({ valid: true, count: 4 })
  })

  it('user tampers with stored ledger rows when verifying integrity, then verifyChain identifies the broken entry', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-tamper')

    let counter = 0
    const ledger = new AuthorizationLedger({
      database,
      createId: () => `dec-${++counter}`,
      now: () => 50_000 + counter
    })

    ledger.recordDecision({
      sessionId: 'session-tamper',
      toolCallId: 'c1',
      toolName: 'Read',
      argsSha256: '1'.repeat(64),
      decision: 'auto_approved',
      reason: 'Auto-approved read.'
    })
    ledger.recordDecision({
      sessionId: 'session-tamper',
      toolCallId: 'c2',
      toolName: 'Bash',
      argsSha256: '2'.repeat(64),
      decision: 'user_denied',
      reason: 'Denied bash.'
    })

    // Mutate decision text directly in SQLite to simulate tampering.
    database.connection
      .prepare('UPDATE authorization_decisions SET decision = ? WHERE id = ?')
      .run('user_approved', 'dec-2')

    expect(ledger.verifyChain('session-tamper')).toMatchObject({
      valid: false,
      count: 2,
      brokenAtId: 'dec-2'
    })
  })

  it('user records session taint flags when private data or external content enters, then flags stay strictly monotonic across restarts', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-taint')

    let clock = 1_000
    const ledger = new AuthorizationLedger({
      database,
      now: () => {
        clock += 50
        return clock
      }
    })

    expect(ledger.readSessionTaint('session-taint')).toEqual({
      sessionId: 'session-taint',
      privateDataRead: false,
      untrustedExternalIngested: false,
      taintedAtTx: 0,
      updatedAt: 0
    })

    const afterPrivate = ledger.recordSessionTaint('session-taint', { privateDataRead: true })
    expect(afterPrivate.privateDataRead).toBe(true)
    expect(afterPrivate.untrustedExternalIngested).toBe(false)
    expect(afterPrivate.taintedAtTx).toBeGreaterThan(0)

    // Attempting to clear privateDataRead with false must never downgrade taint.
    const afterExternal = ledger.recordSessionTaint('session-taint', {
      privateDataRead: false,
      untrustedExternalIngested: true
    })
    expect(afterExternal.privateDataRead).toBe(true)
    expect(afterExternal.untrustedExternalIngested).toBe(true)
    expect(afterExternal.taintedAtTx).toBeGreaterThan(afterPrivate.taintedAtTx)

    // Fresh ledger instance reading the same DB observes persisted monotonic taint.
    const reopened = new AuthorizationLedger({ database })
    expect(reopened.readSessionTaint('session-taint')).toEqual(afterExternal)
    const attemptedReset = reopened.recordSessionTaint('session-taint', {
      privateDataRead: false,
      untrustedExternalIngested: false
    })
    expect(attemptedReset.privateDataRead).toBe(true)
    expect(attemptedReset.untrustedExternalIngested).toBe(true)
    expect(attemptedReset.taintedAtTx).toBe(afterExternal.taintedAtTx)
  })
})
