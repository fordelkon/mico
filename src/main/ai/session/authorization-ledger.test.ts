import { createHash } from 'node:crypto'

import { canonicalJson } from '@main/data/canonical-json'
import type { SessionDatabase } from '@main/data/sessions/database'
import { afterEach, describe, expect, it } from 'vitest'
import { openSessionDatabase, removeTemporaryPaths } from './__tests__/test-helpers'
import { AuthorizationLedger } from './governance/authorization-ledger'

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
      sensitivityTier: 'none',
      taintedTurnId: null,
      declassifiedAtTx: null,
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

  it('user mixes legacy null-source rows with classifier rows when verifying ledger, then backward-compatible hash chain validates cleanly', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-compat')

    // Construct a genuine legacy pre-0005 row whose hash omits decisionSource and rationale.
    const legacyCanonical = canonicalJson({
      id: 'dec-legacy',
      txId: 1,
      sessionId: 'session-compat',
      runId: null,
      stepIndex: null,
      approvalId: null,
      toolCallId: 'call-legacy',
      toolName: 'Read',
      argsSha256: '1'.repeat(64),
      decision: 'auto_approved',
      reason: 'Auto-approved Read by legacy policy.',
      intent: null,
      sandboxMode: null,
      actor: 'policy',
      ruleScopeJson: null,
      modifiedArgsSha256: null,
      feedback: null,
      createdAt: 10_000
    })
    const legacyEntryHash = createHash('sha256').update(legacyCanonical).digest('hex')

    database.connection
      .prepare(
        `INSERT INTO authorization_decisions (
           id, tx_id, session_id, run_id, step_index, approval_id,
           tool_call_id, tool_name, args_sha256, decision, reason,
           intent, sandbox_mode, actor, rule_scope_json, modified_args_sha256,
           feedback, decision_source, rationale, discharged_at, witness_digest,
           prev_hash, entry_hash, created_at
         ) VALUES (
           'dec-legacy', 1, 'session-compat', NULL, NULL, NULL,
           'call-legacy', 'Read', ?, 'auto_approved', 'Auto-approved Read by legacy policy.',
           NULL, NULL, 'policy', NULL, NULL,
           NULL, NULL, NULL, NULL, NULL,
           NULL, ?, 10000
         )`
      )
      .run('1'.repeat(64), legacyEntryHash)

    let counter = 0
    const ledger = new AuthorizationLedger({
      database,
      createId: () => `dec-new-${++counter}`,
      now: () => 20_000 + counter
    })

    const classifierDecision = ledger.recordDecision({
      sessionId: 'session-compat',
      toolCallId: 'call-cls',
      toolName: 'Edit',
      argsSha256: '2'.repeat(64),
      decision: 'auto_approved',
      reason: 'classifier: Edit aligns with user request.',
      actor: 'classifier',
      decisionSource: 'classifier',
      rationale: 'Edit aligns with user request.'
    })

    const userDecision = ledger.recordDecision({
      sessionId: 'session-compat',
      toolCallId: 'call-usr',
      toolName: 'Bash',
      argsSha256: '3'.repeat(64),
      decision: 'user_approved',
      reason: 'User approved command.',
      actor: 'user',
      decisionSource: 'user'
    })

    expect(classifierDecision.prevHash).toBe(legacyEntryHash)
    expect(classifierDecision.decisionSource).toBe('classifier')
    expect(classifierDecision.rationale).toBe('Edit aligns with user request.')
    expect(userDecision.prevHash).toBe(classifierDecision.entryHash)
    expect(userDecision.decisionSource).toBe('user')
    expect(userDecision.rationale).toBeNull()

    expect(ledger.verifyChain('session-compat')).toEqual({ valid: true, count: 3 })
    const listed = ledger.listDecisions('session-compat')
    expect(
      listed.map((row) => ({ id: row.id, source: row.decisionSource, rationale: row.rationale }))
    ).toEqual([
      { id: 'dec-legacy', source: null, rationale: null },
      { id: 'dec-new-1', source: 'classifier', rationale: 'Edit aligns with user request.' },
      { id: 'dec-new-2', source: 'user', rationale: null }
    ])
  })

  it('user tampers with decision_source or rationale when verifying integrity, then verifyChain flags the exact broken entry', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-tamper-source')
    insertSessionRow(database, 'session-tamper-rationale')
    insertSessionRow(database, 'session-tamper-nullify')
    insertSessionRow(database, 'session-tamper-inject-legacy')

    const ledger = new AuthorizationLedger({ database, now: () => 30_000 })

    const rowA = ledger.recordDecision({
      id: 'dec-src',
      sessionId: 'session-tamper-source',
      toolCallId: 'c1',
      toolName: 'Edit',
      argsSha256: '1'.repeat(64),
      decision: 'auto_approved',
      reason: 'classifier: Safe edit.',
      actor: 'classifier',
      decisionSource: 'classifier',
      rationale: 'Safe edit.'
    })
    database.connection
      .prepare('UPDATE authorization_decisions SET decision_source = ? WHERE id = ?')
      .run('user', rowA.id)
    expect(ledger.verifyChain('session-tamper-source')).toMatchObject({
      valid: false,
      brokenAtId: 'dec-src'
    })

    const rowB = ledger.recordDecision({
      id: 'dec-rat',
      sessionId: 'session-tamper-rationale',
      toolCallId: 'c2',
      toolName: 'Edit',
      argsSha256: '2'.repeat(64),
      decision: 'auto_approved',
      reason: 'classifier: Safe edit.',
      actor: 'classifier',
      decisionSource: 'classifier',
      rationale: 'Safe edit.'
    })
    database.connection
      .prepare('UPDATE authorization_decisions SET rationale = ? WHERE id = ?')
      .run('Forged rationale.', rowB.id)
    expect(ledger.verifyChain('session-tamper-rationale')).toMatchObject({
      valid: false,
      brokenAtId: 'dec-rat'
    })

    const rowC = ledger.recordDecision({
      id: 'dec-null',
      sessionId: 'session-tamper-nullify',
      toolCallId: 'c3',
      toolName: 'Edit',
      argsSha256: '3'.repeat(64),
      decision: 'auto_approved',
      reason: 'classifier: Safe edit.',
      actor: 'classifier',
      decisionSource: 'classifier',
      rationale: 'Safe edit.'
    })
    database.connection
      .prepare(
        'UPDATE authorization_decisions SET decision_source = NULL, rationale = NULL WHERE id = ?'
      )
      .run(rowC.id)
    expect(ledger.verifyChain('session-tamper-nullify')).toMatchObject({
      valid: false,
      brokenAtId: 'dec-null'
    })

    const rowD = ledger.recordDecision({
      id: 'dec-legacy-row',
      sessionId: 'session-tamper-inject-legacy',
      toolCallId: 'c4',
      toolName: 'Read',
      argsSha256: '4'.repeat(64),
      decision: 'auto_approved',
      reason: 'Legacy auto-approved read.',
      actor: 'policy'
    })
    database.connection
      .prepare('UPDATE authorization_decisions SET decision_source = ? WHERE id = ?')
      .run('classifier', rowD.id)
    expect(ledger.verifyChain('session-tamper-inject-legacy')).toMatchObject({
      valid: false,
      brokenAtId: 'dec-legacy-row'
    })
  })

  it('user appends 0007 approvalMode and grantId rows after pre-0007 rows when verifying integrity, then chain validates and detects tampering', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-v7-compat')

    // Insert a genuine pre-0007 (0005-0006) row whose hash includes decisionSource/rationale
    // and omits approvalMode and grantId.
    const pre0007Canonical = canonicalJson({
      id: 'dec-v6',
      txId: 1,
      sessionId: 'session-v7-compat',
      runId: null,
      stepIndex: null,
      approvalId: null,
      toolCallId: 'call-v6',
      toolName: 'Edit',
      argsSha256: '1'.repeat(64),
      decision: 'auto_approved',
      reason: 'classifier: Safe edit.',
      intent: null,
      sandboxMode: 'seatbelt',
      actor: 'classifier',
      ruleScopeJson: null,
      modifiedArgsSha256: null,
      feedback: null,
      decisionSource: 'classifier',
      rationale: 'Safe edit.',
      createdAt: 10_000
    })
    const pre0007Hash = createHash('sha256').update(pre0007Canonical).digest('hex')

    database.connection
      .prepare(
        `INSERT INTO authorization_decisions (
           id, tx_id, session_id, run_id, step_index, approval_id,
           tool_call_id, tool_name, args_sha256, decision, reason,
           intent, sandbox_mode, approval_mode, grant_id, actor, rule_scope_json,
           modified_args_sha256, feedback, decision_source, rationale,
           discharged_at, witness_digest, prev_hash, entry_hash, created_at
         ) VALUES (
           'dec-v6', 1, 'session-v7-compat', NULL, NULL, NULL,
           'call-v6', 'Edit', ?, 'auto_approved', 'classifier: Safe edit.',
           NULL, 'seatbelt', NULL, NULL, 'classifier', NULL,
           NULL, NULL, 'classifier', 'Safe edit.',
           NULL, NULL, NULL, ?, 10000
         )`
      )
      .run('1'.repeat(64), pre0007Hash)

    let counter = 0
    const ledger = new AuthorizationLedger({
      database,
      createId: () => `dec-v7-${++counter}`,
      now: () => 20_000 + counter
    })

    const grantBacked = ledger.recordDecision({
      sessionId: 'session-v7-compat',
      toolCallId: 'call-v7-1',
      toolName: 'Bash',
      argsSha256: '2'.repeat(64),
      decision: 'session_rule_approved',
      reason: 'Matched approval grant.',
      sandboxMode: 'seatbelt',
      approvalMode: 'ask',
      grantId: 'grant-42',
      actor: 'policy',
      decisionSource: 'policy'
    })

    expect(grantBacked.prevHash).toBe(pre0007Hash)
    expect(grantBacked.approvalMode).toBe('ask')
    expect(grantBacked.grantId).toBe('grant-42')
    expect(ledger.verifyChain('session-v7-compat')).toEqual({ valid: true, count: 2 })
    expect(
      ledger.listDecisions('session-v7-compat').map((row) => ({
        id: row.id,
        approvalMode: row.approvalMode,
        grantId: row.grantId
      }))
    ).toEqual([
      { id: 'dec-v6', approvalMode: null, grantId: null },
      { id: 'dec-v7-1', approvalMode: 'ask', grantId: 'grant-42' }
    ])

    // Mutating grant_id breaks chain verification on the exact tampered row.
    database.connection
      .prepare('UPDATE authorization_decisions SET grant_id = ? WHERE id = ?')
      .run('grant-forged', grantBacked.id)
    expect(ledger.verifyChain('session-v7-compat')).toMatchObject({
      valid: false,
      brokenAtId: grantBacked.id
    })

    // Restoring grant_id and injecting approval_mode onto the pre-0007 row also fails verification.
    database.connection
      .prepare('UPDATE authorization_decisions SET grant_id = ? WHERE id = ?')
      .run('grant-42', grantBacked.id)
    database.connection
      .prepare("UPDATE authorization_decisions SET approval_mode = 'auto' WHERE id = 'dec-v6'")
      .run()
    expect(ledger.verifyChain('session-v7-compat')).toMatchObject({
      valid: false,
      brokenAtId: 'dec-v6'
    })
  })

  it('user escalates taint across turns when tools run, then turn attribution stays scoped', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-tier')
    insertSessionRow(database, 'session-tier-clean')

    let clock = 5_000
    const ledger = new AuthorizationLedger({
      database,
      now: () => (clock += 100)
    })

    // 1. Turn 1 records workspace_source + untrusted external ingestion.
    const turn1Taint = ledger.recordSessionTaint('session-tier', {
      privateDataRead: true,
      sensitivityTier: 'workspace_source',
      untrustedExternalIngested: true,
      taintedTurnId: 'turn-1'
    })
    expect(turn1Taint.privateDataRead).toBe(true)
    expect(turn1Taint.untrustedExternalIngested).toBe(true)
    expect(turn1Taint.sensitivityTier).toBe('workspace_source')
    expect(turn1Taint.taintedTurnId).toBe('turn-1')
    expect(turn1Taint.declassifiedAtTx).toBeNull()
    expect(turn1Taint.taintedAtTx).toBeGreaterThan(0)

    // 2. Turn 2 escalates to sensitive_secret WITHOUT untrusted ingestion:
    // persists sensitive_secret, keeps monotonic untrustedExternalIngested, advances
    // taintedAtTx, and preserves taintedTurnId as 'turn-1' so Turn 1's untrusted
    // ingestion is never re-attributed to 'turn-2' across restarts.
    const turn2SecretEscalation = ledger.recordSessionTaint('session-tier', {
      sensitivityTier: 'sensitive_secret',
      untrustedExternalIngested: false,
      taintedTurnId: 'turn-2'
    })
    expect(turn2SecretEscalation.privateDataRead).toBe(true)
    expect(turn2SecretEscalation.untrustedExternalIngested).toBe(true)
    expect(turn2SecretEscalation.sensitivityTier).toBe('sensitive_secret')
    expect(turn2SecretEscalation.taintedTurnId).toBe('turn-1')
    expect(turn2SecretEscalation.taintedAtTx).toBeGreaterThan(turn1Taint.taintedAtTx)

    // 3. Turn 2 subsequently ingests untrusted data: refreshes taintedTurnId to 'turn-2'
    // and advances taintedAtTx so retry recovery preserves Turn 2's untrusted taint.
    const turn2UntrustedRefresh = ledger.recordSessionTaint('session-tier', {
      untrustedExternalIngested: true,
      taintedTurnId: 'turn-2'
    })
    expect(turn2UntrustedRefresh.privateDataRead).toBe(true)
    expect(turn2UntrustedRefresh.untrustedExternalIngested).toBe(true)
    expect(turn2UntrustedRefresh.sensitivityTier).toBe('sensitive_secret')
    expect(turn2UntrustedRefresh.taintedTurnId).toBe('turn-2')
    expect(turn2UntrustedRefresh.taintedAtTx).toBeGreaterThan(turn2SecretEscalation.taintedAtTx)

    // 4. Turn 3 downgrade attempt never downgrades sensitivityTier and keeps taintedTurnId 'turn-2'.
    const turn3DowngradeAttempt = ledger.recordSessionTaint('session-tier', {
      sensitivityTier: 'workspace_source',
      untrustedExternalIngested: false,
      taintedTurnId: 'turn-3'
    })
    expect(turn3DowngradeAttempt.privateDataRead).toBe(true)
    expect(turn3DowngradeAttempt.untrustedExternalIngested).toBe(true)
    expect(turn3DowngradeAttempt.sensitivityTier).toBe('sensitive_secret')
    expect(turn3DowngradeAttempt.taintedTurnId).toBe('turn-2')
    expect(turn3DowngradeAttempt.taintedAtTx).toBe(turn2UntrustedRefresh.taintedAtTx)

    // 5. Escalation from clean workspace_source (untrusted: false, turn-1) to
    // sensitive_secret + untrusted: true (turn-2) advances taintedTurnId to 'turn-2'.
    const cleanWorkspace = ledger.recordSessionTaint('session-tier-clean', {
      privateDataRead: true,
      sensitivityTier: 'workspace_source',
      untrustedExternalIngested: false,
      taintedTurnId: 'turn-1'
    })
    expect(cleanWorkspace.privateDataRead).toBe(true)
    expect(cleanWorkspace.untrustedExternalIngested).toBe(false)
    expect(cleanWorkspace.sensitivityTier).toBe('workspace_source')
    expect(cleanWorkspace.taintedTurnId).toBe('turn-1')

    const cleanToSecretUntrusted = ledger.recordSessionTaint('session-tier-clean', {
      sensitivityTier: 'sensitive_secret',
      untrustedExternalIngested: true,
      taintedTurnId: 'turn-2'
    })
    expect(cleanToSecretUntrusted.privateDataRead).toBe(true)
    expect(cleanToSecretUntrusted.untrustedExternalIngested).toBe(true)
    expect(cleanToSecretUntrusted.sensitivityTier).toBe('sensitive_secret')
    expect(cleanToSecretUntrusted.taintedTurnId).toBe('turn-2')
    expect(cleanToSecretUntrusted.taintedAtTx).toBeGreaterThan(cleanWorkspace.taintedAtTx)
  })
})
