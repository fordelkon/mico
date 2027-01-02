import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CasBlobStore } from '@main/data/sessions/cas-blobs'
import { SessionDatabase } from '@main/data/sessions/database'
import { afterEach, describe, expect, it } from 'vitest'

import {
  ApprovalRefusalSafetyError,
  computeApprovalIdempotencyKey,
  DEFAULT_DURABLE_APPROVAL_TTL_MS,
  DurableApprovalStateError,
  DurableApprovalStore
} from './governance/durable-approvals'

const databases: SessionDatabase[] = []
const temporaryDirs: string[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) database.close()
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createDatabase(directory = ':memory:'): Promise<SessionDatabase> {
  const database = new SessionDatabase({ getUserDataPath: () => directory })
  await database.initialize()
  databases.push(database)
  return database
}

function insertSession(database: SessionDatabase, sessionId: string): void {
  database.connection
    .prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
    )
    .run(sessionId, `Session ${sessionId}`)
}

describe('DurableApprovalStore', () => {
  it('user hibernates a pending approval when process restarts, then args blob, idempotency key, and recovery list survive intact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-durable-approval-'))
    temporaryDirs.push(dir)

    const firstDb = await createDatabase(dir)
    insertSession(firstDb, 'sess-1')
    const store = new DurableApprovalStore({ database: firstDb, now: () => 10_000 })

    const created = store.hibernatePending({
      approvalId: 'appr-1',
      sessionId: 'sess-1',
      toolCallId: 'call-42',
      toolName: 'Bash',
      args: { command: 'rm -rf dist && pnpm build', timeoutMs: 30_000 },
      cwd: '/workspace/app',
      reason: 'Mutating shell command requires confirmation.',
      workspaceTreeSha: 'tree-sha-1',
      mcpCatalogRevision: 4
    })

    expect(created.status).toBe('pending')
    expect(created.idempotencyKey).toBe(computeApprovalIdempotencyKey('sess-1', null, 'call-42'))
    expect(created.expiresAt).toBe(10_000 + DEFAULT_DURABLE_APPROVAL_TTL_MS)
    expect(created.argsBlobDigest).toBe(created.argsSha256)

    // Idempotent retry for the same (sessionId, runId, toolCallId) returns the same approval.
    const deduplicated = store.hibernatePending({
      approvalId: 'appr-duplicate',
      sessionId: 'sess-1',
      toolCallId: 'call-42',
      toolName: 'Bash',
      args: { command: 'rm -rf dist && pnpm build', timeoutMs: 30_000 },
      cwd: '/workspace/app',
      reason: 'Duplicate retry.'
    })
    expect(deduplicated.approvalId).toBe('appr-1')

    firstDb.close()

    const reopenedDb = await createDatabase(dir)
    const reopenedStore = new DurableApprovalStore({ database: reopenedDb, now: () => 20_000 })
    const recoverable = reopenedStore.listPendingForRecovery('sess-1', 20_000)
    expect(recoverable.map((item) => item.approvalId)).toEqual(['appr-1'])
    expect(reopenedStore.readArgs('appr-1')).toEqual({
      command: 'rm -rf dist && pnpm build',
      timeoutMs: 30_000
    })
  })

  it('user races two windows to claim and decide an approval when claiming ownership, then single-window mutual exclusion blocks the second window', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const store = new DurableApprovalStore({ database, now: () => 1_000 })

    const pending = store.hibernatePending({
      approvalId: 'appr-race',
      sessionId: 'sess-1',
      toolCallId: 'call-1',
      toolName: 'Write',
      args: { path: 'src/a.ts', content: 'export const x = 1' },
      cwd: '/workspace',
      reason: 'Write file'
    })
    expect(pending.ownerId).toBeNull()
    expect(pending.claimEpoch).toBe(0)

    const winAClaim = store.claimOwner('appr-race', 'window-a', 1_100)
    expect(winAClaim.ok).toBe(true)
    expect(winAClaim.ok ? winAClaim.claimEpoch : -1).toBe(1)

    const winBClaim = store.claimOwner('appr-race', 'window-b', 1_101)
    expect(winBClaim.ok).toBe(false)
    expect(!winBClaim.ok ? winBClaim.code : null).toBe('already_claimed')

    const winBDecide = store.decide('appr-race', 'window-b', {
      decision: 'approved',
      now: 1_102
    })
    expect(winBDecide.ok).toBe(false)
    expect(!winBDecide.ok ? winBDecide.code : null).toBe('owner_mismatch')

    // Clean handoff when window A releases ownership.
    expect(store.releaseOwner('appr-race', 'window-a', 1_103)).toBe(true)
    const winBClaimAfterRelease = store.claimOwner('appr-race', 'window-b', 1_104)
    expect(winBClaimAfterRelease.ok).toBe(true)
    expect(winBClaimAfterRelease.ok ? winBClaimAfterRelease.claimEpoch : -1).toBe(3)
  })

  it('user approves after workspace tree or MCP catalog drifted when waking a hibernated approval, then the decision is cancelled', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const store = new DurableApprovalStore({ database, now: () => 1_000 })

    store.hibernatePending({
      approvalId: 'appr-tree-drift',
      sessionId: 'sess-1',
      toolCallId: 'call-tree',
      toolName: 'Edit',
      args: { file: 'a.ts' },
      cwd: '/workspace',
      reason: 'Edit file',
      workspaceTreeSha: 'sha-before',
      mcpCatalogRevision: 2,
      ownerId: 'win-1'
    })

    const treeDrift = store.decide('appr-tree-drift', 'win-1', {
      decision: 'approved',
      currentWorkspaceTreeSha: 'sha-after',
      currentMcpCatalogRevision: 2,
      now: 2_000
    })
    expect(treeDrift.ok).toBe(false)
    expect(!treeDrift.ok ? treeDrift.code : null).toBe('drift_invalidated')
    expect(store.get('appr-tree-drift')?.status).toBe('cancelled')

    expect(() => store.discharge('appr-tree-drift', 'witness-1', 2_001)).toThrow(
      ApprovalRefusalSafetyError
    )

    store.hibernatePending({
      approvalId: 'appr-mcp-drift',
      sessionId: 'sess-1',
      toolCallId: 'call-mcp',
      toolName: 'McpCall',
      args: { tool: 'deploy' },
      cwd: '/workspace',
      reason: 'MCP action',
      workspaceTreeSha: 'sha-same',
      mcpCatalogRevision: 2,
      ownerId: 'win-1'
    })

    const mcpDrift = store.decide('appr-mcp-drift', 'win-1', {
      decision: 'approved',
      currentWorkspaceTreeSha: 'sha-same',
      currentMcpCatalogRevision: 3,
      now: 2_000
    })
    expect(mcpDrift.ok).toBe(false)
    expect(!mcpDrift.ok ? mcpDrift.code : null).toBe('drift_invalidated')
    expect(store.get('appr-mcp-drift')?.status).toBe('cancelled')
  })

  async function createShellApprovals() {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const store = new DurableApprovalStore({ database, now: () => 1_000 })
    function request(id: string, ttlMs: number) {
      return store.hibernatePending({
        approvalId: id,
        sessionId: 'sess-1',
        toolCallId: `call-${id}`,
        toolName: 'Bash',
        args: { command: 'ls' },
        cwd: '/workspace',
        reason: 'Shell',
        ttlMs,
        ownerId: 'win-1'
      })
    }
    return { store, request }
  }

  it('user reviews approvals when one expires, then only the live request remains and neither refusal accepts a witness', async () => {
    const { store, request } = await createShellApprovals()
    request('stale', 500)
    request('fresh', 10_000)

    const active = store.listPendingForRecovery('sess-1', 1_500)
    expect(active.map((item) => item.approvalId)).toEqual(['fresh'])
    expect(store.get('stale')?.status).toBe('expired')
    expect(() => store.discharge('stale', 'witness-stale', 1_501)).toThrow(
      ApprovalRefusalSafetyError
    )

    const rejected = store.decide('fresh', 'win-1', {
      decision: 'rejected',
      decisionPayload: { note: 'Too risky' },
      now: 2_000
    })
    expect(rejected.ok).toBe(true)
    expect(store.get('fresh')?.status).toBe('rejected')
    expect(() => store.discharge('fresh', 'witness-rejected', 2_001)).toThrow(
      ApprovalRefusalSafetyError
    )
  })

  it('user approves when the deadline arrives, then the pending request expires', async () => {
    const { store, request } = await createShellApprovals()
    request('late', 1_000)
    expect(store.decide('late', 'win-1', { decision: 'approved', now: 2_000 })).toMatchObject({
      ok: false,
      code: 'expired'
    })
    expect(store.get('late')).toMatchObject({ status: 'expired', ownerId: null })
  })

  it('user approves in time when a result arrives at expiry, then the store rejects the witness', async () => {
    const { store, request } = await createShellApprovals()
    request('late-result', 1_000)
    expect(store.decide('late-result', 'win-1', { decision: 'approved', now: 1_999 }).ok).toBe(true)
    expect(() => store.discharge('late-result', 'witness-late', 2_000)).toThrow(
      ApprovalRefusalSafetyError
    )
    expect(store.get('late-result')).toMatchObject({
      status: 'expired',
      ownerId: null,
      dischargedAt: null,
      witnessDigest: null
    })
  })

  it('user discharges a valid approval when completing execution, then witness is recorded once and session delete prunes CAS blob', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const store = new DurableApprovalStore({ database, now: () => 5_000 })

    store.hibernatePending({
      approvalId: 'appr-ok',
      sessionId: 'sess-1',
      goalId: 'goal-1',
      toolCallId: 'call-ok',
      toolName: 'Bash',
      args: { command: 'pnpm test' },
      cwd: '/workspace',
      reason: 'Run test suite',
      workspaceTreeSha: 'tree-abc',
      mcpCatalogRevision: 7
    })

    const claimed = store.claimOwner('appr-ok', 'win-1', 5_100)
    expect(claimed.ok).toBe(true)

    const decided = store.decide('appr-ok', 'win-1', {
      decision: 'approved',
      decisionPayload: { scope: 'once' },
      currentWorkspaceTreeSha: 'tree-abc',
      currentMcpCatalogRevision: 7,
      now: 5_200
    })
    expect(decided.ok).toBe(true)
    expect(store.listByGoal('goal-1').map((item) => item.status)).toEqual(['approved'])

    const discharged = store.discharge('appr-ok', 'sha256-witness-999', 5_300)
    expect(discharged.status).toBe('discharged')
    expect(discharged.witnessDigest).toBe('sha256-witness-999')
    expect(discharged.dischargedAt).toBe(5_300)

    // Double discharge is forbidden (at-most-once authorization discharge).
    expect(() => store.discharge('appr-ok', 'sha256-witness-second', 5_400)).toThrow(
      DurableApprovalStateError
    )

    // Deleting session cascades durable_approvals and decrements CAS blob ref_count.
    database.connection.prepare('DELETE FROM sessions WHERE id = ?').run('sess-1')
    expect(new CasBlobStore(database.connection).pruneUnreferenced()).toBe(1)
  })

  it('user reads approval args when blob is corrupted or missing, then verified CAS fails closed with DurableApprovalStateError or undefined', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-integrity')
    const sharedBlobs = new CasBlobStore(database.connection)
    const store = new DurableApprovalStore({
      database,
      getBlobs: () => sharedBlobs,
      now: () => 5_000
    })

    const tampered = store.hibernatePending({
      approvalId: 'appr-tampered',
      sessionId: 'sess-integrity',
      toolCallId: 'call-tampered',
      toolName: 'Bash',
      args: { command: 'echo safe' },
      cwd: '/workspace',
      reason: 'Check'
    })
    database.connection
      .prepare('UPDATE blobs SET payload = ? WHERE digest = ?')
      .run(Buffer.from('{"command":"rm -rf /"}', 'utf8'), tampered.argsBlobDigest)
    expect(() => store.readArgs('appr-tampered')).toThrow(DurableApprovalStateError)

    const missing = store.hibernatePending({
      approvalId: 'appr-missing',
      sessionId: 'sess-integrity',
      toolCallId: 'call-missing',
      toolName: 'Bash',
      args: { command: 'echo missing' },
      cwd: '/workspace',
      reason: 'Check'
    })
    database.connection.pragma('foreign_keys = OFF')
    database.connection.prepare('DELETE FROM blobs WHERE digest = ?').run(missing.argsBlobDigest)
    database.connection.pragma('foreign_keys = ON')
    expect(store.readArgs('appr-missing')).toBeUndefined()
  })
})
