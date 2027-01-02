import { join } from 'node:path'

import { CasBlobStore } from '@main/data/sessions/cas-blobs'
import { SessionDatabase } from '@main/data/sessions/database'
import { sessionMigrations } from '@main/data/sessions/migrations'
import type { SubagentWorkerHistorySnapshot } from '@mico/coding-agent'
import type { SubagentEventRecord, SubagentRunRecord } from '@mico/protocol'
import { SubagentEventRecordSchema, SubagentRunRecordSchema } from '@mico/protocol/schemas'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'

import {
  createSessionStore,
  createTemporaryWorkspace,
  openSessionDatabase,
  removeTemporaryPaths,
  TEST_PROFILE
} from '../__tests__/test-helpers'
import { SessionEventLog } from '../persistence/event-log'
import { EVENT_PAYLOAD_INLINE_MAX_BYTES, SubagentRunsRepo } from './index'

const APPROVAL_UUID = '00000000-0000-4000-8000-000000000042'
const ARTIFACT_HANDLE = 'a1b2c3d4e5f60718293a4b5c'

function createRepoFixture(
  database: SessionDatabase,
  options: { now?: () => number; ownerId?: string } = {}
) {
  let idSeq = 0
  let clock = 10_000
  const createId = () => `id-${++idSeq}`
  const now = options.now ?? (() => (clock += 100))
  const eventLog = new SessionEventLog({ database, createId, now })
  const repo = new SubagentRunsRepo({
    database,
    createId,
    now,
    ownerId: options.ownerId ?? 'test-owner',
    eventLog
  })
  return { repo, eventLog }
}

function seedSessionAndParentRun(
  database: SessionDatabase,
  sessionId = 'session-1',
  runId = 'run-parent-1'
): void {
  const db = database.connection
  db.prepare(
    `INSERT OR IGNORE INTO sessions (id, title, created_at, updated_at, last_activity_at)
     VALUES (?, 'Subagent Test Session', 1000, 1000, 1000)`
  ).run(sessionId)
  db.prepare(
    `INSERT OR IGNORE INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
     VALUES (?, ?, 'main', 1, 1, 1000)`
  ).run(`turn-${runId}`, sessionId)
  db.prepare(
    `INSERT OR IGNORE INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at)
     VALUES (?, ?, 'main', ?, 1, ?, 'running', 1000)`
  ).run(runId, sessionId, `turn-${runId}`, `req-${runId}`)
}

function buildRunRecord(overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    runId: 'srun-1',
    sessionId: 'session-1',
    parentRunId: 'run-parent-1',
    parentToolCallId: 'call-spawn-1',
    role: 'coder',
    title: 'Implement parser',
    task: 'Refactor the parser module and verify unit tests.',
    premises: [{ kind: 'checked', source: 'src/parser.ts:12', claim: 'Tokenizer emits EOF once.' }],
    state: 'queued',
    contextMode: 'isolated',
    effectiveContextMode: 'isolated',
    isolationMode: 'worktree',
    sandboxMode: 'workspace-write',
    approvalMode: 'ask',
    delegationDepth: 1,
    modelKey: 'anthropic:claude-sonnet-4',
    budget: {
      stepsUsed: 0,
      maxSteps: 10,
      toolCallsUsed: 0,
      maxToolCalls: 32,
      inputTokensUsed: 0,
      maxInputTokens: 64_000,
      elapsedMs: 0,
      timeoutMs: 180_000
    },
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      stepsWithUsage: 0
    },
    worktree: {
      state: 'active',
      worktreePath: '/tmp/wt/worker-coder-1',
      branchName: 'mico/subagent/worker-coder-1',
      baseCommit: 'abc1234',
      ownedPaths: ['src/parser.ts'],
      mergePolicy: 'manual'
    },
    createdAt: 10_000,
    updatedAt: 10_000,
    ...overrides
  }
}

function buildHistorySnapshot(
  overrides: Partial<SubagentWorkerHistorySnapshot> = {}
): SubagentWorkerHistorySnapshot {
  return {
    runId: 'srun-1',
    role: 'coder',
    outputFormat: 'markdown',
    effectiveContextMode: 'isolated',
    forkPrefix: [],
    ownedPaths: ['src/parser.ts'],
    verifyCommand: 'pnpm vitest run src/parser.test.ts',
    messages: [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'Refactor the parser module.' }]
      }
    ],
    updatedAt: 10_000,
    ...overrides
  }
}

describe('SubagentRunsRepo', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user creates and queries parent and nested subagent runs when filtering by session, parent, or state, then records round-trip losslessly', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database, 'session-1', 'run-parent-1')
    seedSessionAndParentRun(database, 'session-2', 'run-parent-2')
    const { repo } = createRepoFixture(database)

    const rootRun = buildRunRecord({ runId: 'srun-root', createdAt: 10_000, updatedAt: 10_000 })
    const rootHistory = buildHistorySnapshot({ runId: 'srun-root' })
    repo.createRun(rootRun, rootHistory)

    const nestedRun = buildRunRecord({
      runId: 'srun-child',
      parentRunId: 'srun-root',
      role: 'explorer',
      title: 'Inspect dependencies',
      state: 'running',
      contextMode: 'fork',
      effectiveContextMode: 'isolated',
      forkFallbackReason: 'cold_cache',
      isolationMode: 'shared-readonly',
      sandboxMode: 'read-only',
      delegationDepth: 2,
      worktree: undefined,
      startedAt: 10_100,
      createdAt: 10_050,
      updatedAt: 10_100
    })
    repo.createRun(nestedRun)

    const otherSessionRun = buildRunRecord({
      runId: 'srun-other',
      sessionId: 'session-2',
      parentRunId: 'run-parent-2',
      createdAt: 10_200,
      updatedAt: 10_200
    })
    repo.createRun(otherSessionRun)

    const loadedRoot = repo.getRun('srun-root')
    expect(loadedRoot).not.toBeNull()
    expect(SubagentRunRecordSchema.parse(loadedRoot)).toEqual(rootRun)
    expect(repo.loadWorkerHistory('srun-root')).toEqual(rootHistory)

    const loadedNested = repo.getRun('srun-child')
    expect(loadedNested).not.toBeNull()
    expect(SubagentRunRecordSchema.parse(loadedNested)).toEqual(nestedRun)
    expect(repo.loadWorkerHistory('srun-child')).toBeNull()
    expect(repo.getRun('missing-run')).toBeNull()

    expect(repo.listRuns({ sessionId: 'session-1' }).map((run) => run.runId)).toEqual([
      'srun-root',
      'srun-child'
    ])
    expect(repo.listRuns({ parentRunId: 'run-parent-1' }).map((run) => run.runId)).toEqual([
      'srun-root'
    ])
    expect(repo.listRuns({ parentRunId: 'srun-root' }).map((run) => run.runId)).toEqual([
      'srun-child'
    ])
    expect(
      repo.listRuns({ sessionId: 'session-1', states: ['running'] }).map((run) => run.runId)
    ).toEqual(['srun-child'])
    expect(repo.listRuns({ sessionId: 'session-1', states: [] })).toEqual([])

    const audits = database.connection
      .prepare<[], { action: string; target_id: string | null }>(
        "SELECT action, target_id FROM audit_journal WHERE action = 'subagent_run_started' ORDER BY rowid ASC"
      )
      .all()
    expect(audits).toEqual([
      { action: 'subagent_run_started', target_id: 'srun-root' },
      { action: 'subagent_run_started', target_id: 'srun-child' },
      { action: 'subagent_run_started', target_id: 'srun-other' }
    ])
  })

  it('user switches branches when a worker pauses, then only a matching parent can continue it', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database)
    seedSessionAndParentRun(database, 'other-session', 'other-parent')
    const db = database.connection
    db.exec(`
      UPDATE runs SET profile_digest = 'profile';
      INSERT INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
        VALUES ('next-turn', 'session-1', 'main', 2, 2, 2000),
               ('fork-turn', 'session-1', 'fork', 3, 3, 3000),
               ('changed-turn', 'session-1', 'main', 4, 4, 4000);
      INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at, profile_digest)
        VALUES ('next', 'session-1', 'main', 'next-turn', 1, 'req-next', 'completed', 2000, 'profile'),
               ('fork', 'session-1', 'fork', 'fork-turn', 1, 'req-fork', 'completed', 3000, 'profile'),
               ('changed', 'session-1', 'main', 'changed-turn', 1, 'req-changed', 'completed', 4000, 'different');
    `)
    const { repo } = createRepoFixture(database)
    const run = buildRunRecord({ assignmentId: 'first' })
    const { runId, usage, budget } = run
    const bound = repo.bindBackgroundNotices(() => ({
      key: 'first',
      text: 'Choose a format.',
      policyKey: 'policy'
    }))
    bound.createRun(run)
    bound.settleRun(runId, {
      state: 'needs_decision',
      usage,
      budget,
      history: buildHistorySnapshot(),
      updatedAt: 11_000,
      finishedAt: 11_000
    })
    expect(bound.canCoordinate(runId)).toBe(true)
    expect(bound.canCoordinate(runId, 'next')).toBe(true)
    expect(bound.canCoordinate(runId, 'changed')).toBe(false)
    expect(bound.canCoordinate(runId, 'fork')).toBe(false)
    expect(bound.canCoordinate(runId, 'other-parent')).toBe(false)
    expect(bound.canCoordinate(runId, 'missing-parent')).toBe(false)
    expect(bound.canCoordinate('missing-worker')).toBe(false)

    const activate = db.prepare("UPDATE sessions SET active_branch_id = ? WHERE id = 'session-1'")
    activate.run('fork')
    expect(bound.canCoordinate(runId)).toBe(false)
    expect(bound.canCoordinate(runId, 'run-parent-1')).toBe(false)
    expect(bound.canCoordinate(runId, 'fork')).toBe(false)
    expect(bound.pendingNotices('run-parent-1', 'policy')).toEqual([])
    activate.run('main')
    expect(bound.canCoordinate(runId, 'next')).toBe(true)
    expect(bound.pendingNotices('run-parent-1', 'policy')).toEqual([
      { key: 'first', text: 'Choose a format.' }
    ])
  })

  it('user updates progress and settles a subagent run when reopening the database, then CAS history survives restart with exact ref counts', async () => {
    const dir = await createTemporaryWorkspace('mico-subagent-reopen-')
    const firstDb = await openSessionDatabase(dir)
    seedSessionAndParentRun(firstDb, 'session-1', 'run-parent-1')
    const { repo: firstRepo } = createRepoFixture(firstDb)

    const initialHistory = buildHistorySnapshot({ runId: 'srun-1' })
    firstRepo.createRun(buildRunRecord({ runId: 'srun-1' }), initialHistory)

    // Updating with the exact same history must not leak CAS ref_count.
    const waiting = firstRepo.updateRunProgress('srun-1', {
      state: 'waiting_approval',
      pendingApprovalId: APPROVAL_UUID,
      startedAt: 10_200,
      updatedAt: 10_300,
      history: initialHistory
    })
    expect(waiting?.state).toBe('waiting_approval')
    expect(waiting?.pendingApprovalId).toBe(APPROVAL_UUID)

    const blobsBeforeSettle = new CasBlobStore(firstDb.connection)
    const initialDigest = firstDb.connection
      .prepare<[string], { history_blob_digest: string }>(
        'SELECT history_blob_digest FROM subagent_runs WHERE id = ?'
      )
      .get('srun-1')?.history_blob_digest
    expect(initialDigest).toBeDefined()
    expect(blobsBeforeSettle.stat(initialDigest!)?.refCount).toBe(1)

    // Clearing pendingApprovalId explicitly removes it without touching unrelated fields.
    const resumed = firstRepo.updateRunProgress('srun-1', {
      state: 'running',
      sandboxMode: 'read-only',
      approvalMode: 'dont-ask',
      pendingApprovalId: null,
      updatedAt: 10_400
    })
    expect(resumed?.pendingApprovalId).toBeUndefined()

    // A delayed update carrying the original limits cannot widen the resumed worker.
    firstRepo.updateRunProgress('srun-1', {
      sandboxMode: 'workspace-write',
      approvalMode: 'ask',
      updatedAt: 10_500
    })

    const finalHistory = buildHistorySnapshot({
      runId: 'srun-1',
      outputFormat: 'json',
      messages: [
        ...initialHistory.messages,
        {
          role: 'assistant',
          parts: [{ type: 'text', text: 'Completed refactor and verified all tests.' }]
        }
      ],
      updatedAt: 11_000
    })

    const settled = firstRepo.settleRun('srun-1', {
      state: 'completed',
      budget: {
        stepsUsed: 3,
        maxSteps: 10,
        toolCallsUsed: 5,
        maxToolCalls: 32,
        inputTokensUsed: 4_200,
        maxInputTokens: 64_000,
        elapsedMs: 900,
        timeoutMs: 180_000
      },
      usage: {
        inputTokens: 4_200,
        cachedInputTokens: 1_000,
        cacheWriteTokens: 200,
        outputTokens: 650,
        reasoningTokens: 150,
        totalTokens: 5_000,
        stepsWithUsage: 3
      },
      summary: 'Parser refactor completed.',
      artifactHandle: ARTIFACT_HANDLE,
      structuredOutput: { filesUpdated: 1, testsPassed: true },
      finishedAt: 11_000,
      updatedAt: 11_000,
      history: finalHistory
    })
    expect(settled).not.toBeNull()
    expect(SubagentRunRecordSchema.parse(settled)).toMatchObject({
      runId: 'srun-1',
      state: 'completed',
      sandboxMode: 'read-only',
      approvalMode: 'dont-ask',
      summary: 'Parser refactor completed.',
      artifactHandle: ARTIFACT_HANDLE,
      structuredOutput: { filesUpdated: 1, testsPassed: true },
      finishedAt: 11_000
    })
    expect(settled?.pendingApprovalId).toBeUndefined()
    expect(blobsBeforeSettle.stat(initialDigest!)?.refCount).toBe(0)
    expect(firstRepo.updateRunProgress('nonexistent', { updatedAt: 11_100 })).toBeNull()
    expect(
      firstRepo.settleRun('nonexistent', {
        state: 'failed',
        budget: buildRunRecord().budget,
        usage: buildRunRecord().usage,
        finishedAt: 11_100,
        updatedAt: 11_100,
        history: finalHistory
      })
    ).toBeNull()

    firstDb.close()

    // Reopen from disk and verify full worker history survives restart.
    const reopenedDb = await openSessionDatabase(dir)
    const { repo: reopenedRepo } = createRepoFixture(reopenedDb)
    expect(reopenedRepo.getRun('srun-1')).toEqual(settled)
    expect(reopenedRepo.loadWorkerHistory('srun-1')).toEqual(finalHistory)

    const settledAudit = reopenedDb.connection
      .prepare<[], { action: string; target_id: string | null }>(
        "SELECT action, target_id FROM audit_journal WHERE action = 'subagent_run_settled'"
      )
      .all()
    expect(settledAudit).toEqual([{ action: 'subagent_run_settled', target_id: 'srun-1' }])
  })

  it('user resumes a worker when a run failed, then the new assignment retains history without stale results', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database)
    const { repo } = createRepoFixture(database)
    const run = buildRunRecord()
    const history = buildHistorySnapshot()
    repo.createRun(run, history)
    repo.settleRun(run.runId, {
      state: 'failed',
      usage: run.usage,
      budget: run.budget,
      summary: 'Prior draft',
      artifactHandle: ARTIFACT_HANDLE,
      structuredOutput: { result: 'draft' },
      error: 'Verification failed',
      finishedAt: 11_000,
      updatedAt: 11_000,
      history
    })
    repo.updateRunProgress(run.runId, { state: 'queued', updatedAt: 12_000 })
    expect(repo.getRun(run.runId)).toEqual({ ...run, updatedAt: 12_000 })
    expect(repo.loadWorkerHistory(run.runId)).toEqual(history)
  })

  it('user restarts when a decision is pending, then the question survives and the reply starts a distinct assignment', async () => {
    const dir = await createTemporaryWorkspace('mico-worker-question-')
    const first = await openSessionDatabase(dir)
    seedSessionAndParentRun(first)
    first.connection.prepare("UPDATE runs SET profile_digest = 'profile'").run()
    const { repo } = createRepoFixture(first)
    const run = buildRunRecord({ assignmentId: 'assignment-1', state: 'running' })
    const history = buildHistorySnapshot()
    const question: SubagentEventRecord = {
      id: 'question',
      runId: run.runId,
      sessionId: run.sessionId,
      role: run.role,
      kind: 'message_sent',
      state: 'needs_decision',
      message: 'Should the parser allow empty input?',
      payload: { assignmentId: 'assignment-1', messageId: 'ask-1', status: 'pending' },
      timestamp: 11_000
    }
    const receipt: SubagentEventRecord = {
      ...question,
      id: 'receipt',
      kind: 'progress',
      message: 'Delivered earlier instructions.',
      payload: { assignmentId: 'assignment-1', messageIds: ['m1', 'm2'], status: 'applied' }
    }
    repo.createRun(run, history)
    repo.appendEvent(receipt)
    repo.appendEvent(question)
    repo.appendEvent(question)
    const bound = repo.bindBackgroundNotices((worker) => ({
      key: worker.assignmentId ?? worker.runId,
      text: worker.summary ?? '',
      policyKey: 'policy'
    }))
    bound.settleRun(run.runId, {
      state: 'needs_decision',
      usage: run.usage,
      budget: run.budget,
      summary: question.message,
      finishedAt: 11_000,
      updatedAt: 11_000,
      history
    })
    first.close()

    const reopened = await openSessionDatabase(dir)
    const { repo: restored } = createRepoFixture(reopened)
    expect(restored.recoverInterrupted(run.sessionId)).toEqual([])
    expect(SubagentRunRecordSchema.parse(restored.getRun(run.runId))).toMatchObject({
      assignmentId: 'assignment-1',
      state: 'needs_decision',
      summary: question.message
    })
    expect(restored.pendingNotices('run-parent-1', 'other-policy')).toEqual([])
    expect(restored.pendingNotices('run-parent-1', 'policy')).toEqual([
      { key: 'assignment-1', text: question.message }
    ])
    restored.updateRunProgress(run.runId, {
      state: 'queued',
      assignmentId: 'assignment-2',
      updatedAt: 12_000
    })
    expect(restored.updateRunProgress(run.runId, { state: 'running', updatedAt: 12_100 })).toEqual({
      ...run,
      assignmentId: 'assignment-2',
      updatedAt: 12_100
    })
    expect(restored.loadWorkerHistory(run.runId)).toEqual(history)
    expect(restored.listEvents(run.runId)).toEqual([receipt, question])
  })

  it('user transitions worktree states through conflict, merge, and discard when reviewing edits, then merge and discard are audited', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database, 'session-1', 'run-parent-1')
    const { repo } = createRepoFixture(database)

    repo.createRun(buildRunRecord({ runId: 'srun-merge' }))
    repo.createRun(buildRunRecord({ runId: 'srun-discard' }))

    const conflicted = repo.updateWorktreeState('srun-merge', {
      state: 'waiting_merge',
      worktree: {
        state: 'conflict',
        worktreePath: '/tmp/wt/worker-merge',
        branchName: 'mico/subagent/worker-merge',
        baseCommit: 'abc1234',
        headCommit: 'def5678',
        ownedPaths: ['src/parser.ts'],
        diffStat: {
          filesChanged: 1,
          insertions: 12,
          deletions: 4,
          paths: ['src/parser.ts']
        },
        conflictFiles: ['src/parser.ts'],
        mergePolicy: 'manual'
      },
      error: 'Base commit diverged.',
      updatedAt: 12_000
    })
    expect(conflicted?.worktree?.state).toBe('conflict')
    expect(conflicted?.worktree?.conflictFiles).toEqual(['src/parser.ts'])

    const merged = repo.updateWorktreeState('srun-merge', {
      state: 'merged',
      worktree: {
        state: 'merged',
        worktreePath: '/tmp/wt/worker-merge',
        branchName: 'mico/subagent/worker-merge',
        baseCommit: 'abc1234',
        headCommit: 'def5678',
        ownedPaths: ['src/parser.ts'],
        diffStat: {
          filesChanged: 1,
          insertions: 12,
          deletions: 4,
          paths: ['src/parser.ts']
        },
        mergePolicy: 'manual'
      },
      finishedAt: 12_500,
      updatedAt: 12_500
    })
    expect(merged?.state).toBe('merged')
    expect(merged?.worktree?.state).toBe('merged')

    const discarded = repo.updateWorktreeState('srun-discard', {
      state: 'discarded',
      worktree: {
        state: 'discarded',
        worktreePath: '/tmp/wt/worker-discard',
        branchName: 'mico/subagent/worker-discard',
        mergePolicy: 'manual'
      },
      summary: 'User discarded worktree.',
      finishedAt: 12_600,
      updatedAt: 12_600
    })
    expect(discarded?.state).toBe('discarded')
    expect(
      repo.updateWorktreeState('missing-run', {
        worktree: { state: 'discarded', mergePolicy: 'manual' },
        updatedAt: 12_700
      })
    ).toBeNull()

    const worktreeAudits = database.connection
      .prepare<[], { action: string; target_id: string | null }>(
        `SELECT action, target_id FROM audit_journal
         WHERE action IN ('subagent_worktree_merged', 'subagent_worktree_discarded')
         ORDER BY rowid ASC`
      )
      .all()
    expect(worktreeAudits).toEqual([
      { action: 'subagent_worktree_merged', target_id: 'srun-merge' },
      { action: 'subagent_worktree_discarded', target_id: 'srun-discard' }
    ])
  })

  it('user appends milestone events including large payloads when deleting a session later, then sequences stay atomic and CAS blobs prune to zero', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database, 'session-1', 'run-parent-1')
    const { repo } = createRepoFixture(database)

    repo.createRun(
      buildRunRecord({ runId: 'srun-events' }),
      buildHistorySnapshot({ runId: 'srun-events' })
    )

    const smallEvent: SubagentEventRecord = {
      id: 'evt-1',
      runId: 'srun-events',
      sessionId: 'session-1',
      role: 'coder',
      kind: 'tool_call',
      state: 'running',
      message: 'Executed Read on src/parser.ts',
      toolCallId: 'call-read-1',
      toolName: 'Read',
      payload: { stepIndex: 1, path: 'src/parser.ts' },
      timestamp: 10_100
    }
    const largeEvent: SubagentEventRecord = {
      id: 'evt-2',
      runId: 'srun-events',
      sessionId: 'session-1',
      role: 'coder',
      kind: 'progress',
      state: 'running',
      message: 'Collected large diagnostics payload',
      payload: { stepIndex: 2, output: 'x'.repeat(EVENT_PAYLOAD_INLINE_MAX_BYTES + 256) },
      timestamp: 10_200
    }

    repo.appendEvent(smallEvent)
    // Duplicate id is idempotent and must not bump last_event_seq.
    repo.appendEvent(smallEvent)
    repo.appendEvent(largeEvent)

    const seqInfo = database.connection
      .prepare<[string], { last_event_seq: number }>(
        'SELECT last_event_seq FROM subagent_runs WHERE id = ?'
      )
      .get('srun-events')
    expect(seqInfo?.last_event_seq).toBe(2)

    const allEvents = repo.listEvents('srun-events')
    expect(allEvents).toHaveLength(2)
    expect(SubagentEventRecordSchema.parse(allEvents[0])).toEqual(smallEvent)
    expect(SubagentEventRecordSchema.parse(allEvents[1])).toEqual(largeEvent)

    // Large payload was spilled into CAS blobs rather than stored inline.
    const storedLargeRow = database.connection
      .prepare<[string], { payload_json: string | null; payload_blob_digest: string | null }>(
        'SELECT payload_json, payload_blob_digest FROM subagent_events WHERE id = ?'
      )
      .get('evt-2')
    expect(storedLargeRow?.payload_json).toBeNull()
    expect(storedLargeRow?.payload_blob_digest).not.toBeNull()

    expect(repo.listEvents('srun-events', { afterTimestamp: 10_100 }).map((e) => e.id)).toEqual([
      'evt-2'
    ])
    expect(repo.listEvents('srun-events', { limit: 1 }).map((e) => e.id)).toEqual(['evt-1'])
    expect(repo.listEvents('srun-events', { limit: 0 })).toEqual([])

    // Deleting the session cascades subagent runs + events and leaves zero orphan CAS blobs.
    database.connection.prepare("DELETE FROM sessions WHERE id = 'session-1'").run()
    const blobs = new CasBlobStore(database.connection)
    expect(blobs.pruneUnreferenced()).toBe(2)
    expect(database.connection.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
  })

  it('user enqueues and consumes subagent steering messages when deduplicating by id, then entries drain atomically in FIFO order', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database, 'session-1', 'run-parent-1')
    const { repo } = createRepoFixture(database)

    repo.createRun(buildRunRecord({ runId: 'srun-steer', state: 'running' }))

    repo.enqueueSteering({
      id: 'steer-1',
      runId: 'srun-steer',
      message: 'Focus only on tokenizer edge cases.',
      createdAt: 10_100
    })
    // Duplicate id is ignored idempotently.
    repo.enqueueSteering({
      id: 'steer-1',
      runId: 'srun-steer',
      message: 'Duplicate ignored payload.',
      createdAt: 10_101
    })
    repo.enqueueSteering({
      id: 'steer-2',
      runId: 'srun-steer',
      message: 'Summarize findings without calling more tools.',
      createdAt: 10_200
    })

    expect(() =>
      repo.enqueueSteering({
        id: 'steer-orphan',
        runId: 'missing-run',
        message: 'Orphan message',
        createdAt: 10_300
      })
    ).toThrow(/Unknown subagent run/i)

    const consumed = repo.consumePendingSteering('srun-steer')
    expect(consumed).toEqual([
      {
        id: 'steer-1',
        runId: 'srun-steer',
        message: 'Focus only on tokenizer edge cases.',
        createdAt: 10_100
      },
      {
        id: 'steer-2',
        runId: 'srun-steer',
        message: 'Summarize findings without calling more tools.',
        createdAt: 10_200
      }
    ])

    // Second consume returns empty because rows are now marked applied.
    expect(repo.consumePendingSteering('srun-steer')).toEqual([])

    const statuses = database.connection
      .prepare<[], { id: string; status: string; applied_tx: number | null }>(
        'SELECT id, status, applied_tx FROM subagent_steering ORDER BY created_at ASC'
      )
      .all()
    expect(statuses).toHaveLength(2)
    expect(statuses.every((row) => row.status === 'applied' && row.applied_tx !== null)).toBe(true)
  })

  it('user sends late guidance when a worker accepts a snapshot, then only included messages are applied', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database)
    const { repo } = createRepoFixture(database)
    const run = buildRunRecord({ state: 'running', assignmentId: 'assignment-1' })
    const { runId } = run
    repo.createRun(run)
    repo.createRun(buildRunRecord({ runId: 'other', state: 'running' }))
    for (const id of ['m1', 'm2', 'late']) {
      repo.enqueueSteering({ id, runId, message: id, createdAt: 10_100 })
    }
    repo.enqueueSteering({ id: 'peer', runId: 'other', message: 'Peer', createdAt: 10_100 })
    const ids = ['m2', 'm1', 'm2', 'peer']
    expect(repo.consumePendingSteering(runId, [])).toEqual([])
    expect(repo.consumePendingSteering(runId, ids).map((entry) => entry.id)).toEqual(['m1', 'm2'])
    expect(repo.consumePendingSteering(runId, ids)).toEqual([])
    repo.settleRun(runId, {
      state: 'completed',
      budget: run.budget,
      usage: run.usage,
      history: buildHistorySnapshot(),
      updatedAt: 11_000,
      finishedAt: 11_000
    })
    expect(
      database.connection
        .prepare("SELECT status, applied_tx FROM subagent_steering WHERE id = 'late'")
        .get()
    ).toEqual({ status: 'expired', applied_tx: null })
    expect(() =>
      repo.enqueueSteering({ id: 'stale', runId, message: 'Stale', createdAt: 11_100 })
    ).toThrow(/no longer active/)
    repo.updateRunProgress(runId, {
      state: 'queued',
      assignmentId: 'assignment-2',
      updatedAt: 12_000
    })
    expect(repo.consumePendingSteering(runId)).toEqual([])
    expect(repo.consumePendingSteering('other')).toMatchObject([{ id: 'peer' }])
  })

  it('user restarts when worker recovery failed after parent settlement, then both recover exactly once', async () => {
    const directory = await createTemporaryWorkspace('mico-worker-recovery-')
    const { database, runtime } = await createSessionStore({ directory })
    const session = runtime.createSession({ title: 'Recovery', defaultProfile: TEST_PROFILE })
    const parent = runtime.startTurn({
      sessionId: session.id,
      requestId: 'req-parent',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Inspect the parser' }] },
      profile: TEST_PROFILE
    })
    const worker = buildRunRecord({
      sessionId: session.id,
      parentRunId: parent.runId,
      state: 'running'
    })
    runtime.subagentRuns.createRun(worker)
    database.close()

    const first = await createSessionStore({ directory })
    // Fail the worker transaction at its final audit write. The parent already committed.
    first.database.connection.exec(`
      CREATE TEMP TRIGGER fail_worker_audit BEFORE INSERT ON audit_journal
      WHEN NEW.action = 'subagent_run_settled'
      BEGIN SELECT RAISE(ABORT, 'worker audit failed'); END;`)
    expect(() => first.runtime.recoverInterruptedRuns()).toThrow('worker audit failed')
    expect(first.runtime.subagentRuns.getRun(worker.runId)?.state).toBe('running')
    first.database.close()

    const reopened = await createSessionStore({ directory })
    expect(reopened.runtime.recoverInterruptedRuns()).toBe(0)
    expect(reopened.runtime.subagentRuns.getRun(worker.runId)?.state).toBe('aborted')
    expect(reopened.runtime.recoverInterruptedRuns()).toBe(0)
    const db = reopened.database.connection
    expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(parent.runId)).toBe(
      'interrupted'
    )
    expect(
      db
        .prepare("SELECT id FROM session_nodes WHERE run_id = ? AND kind = 'run_failed'")
        .all(parent.runId)
    ).toHaveLength(1)
    expect(
      db
        .prepare(
          `SELECT action, target_id FROM audit_journal WHERE run_id = ?
         AND action IN ('run_interrupted', 'subagent_run_settled') ORDER BY tx_id`
        )
        .all(parent.runId)
    ).toEqual([
      { action: 'run_interrupted', target_id: parent.runId },
      { action: 'subagent_run_settled', target_id: worker.runId }
    ])
  })

  it('user restarts the host when active and waiting-merge subagents exist, then interrupted active runs abort while waiting-merge survives', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database, 'session-1', 'run-parent-1')
    seedSessionAndParentRun(database, 'session-2', 'run-parent-2')
    const { repo } = createRepoFixture(database)

    repo.createRun(buildRunRecord({ runId: 'srun-queued', state: 'queued', createdAt: 1_000 }))
    repo.createRun(buildRunRecord({ runId: 'srun-running', state: 'running', createdAt: 1_100 }))
    repo.createRun(
      buildRunRecord({
        runId: 'srun-approval',
        state: 'waiting_approval',
        pendingApprovalId: APPROVAL_UUID,
        createdAt: 1_200
      })
    )
    repo.createRun(
      buildRunRecord({ runId: 'srun-question', state: 'waiting_parent', createdAt: 1_250 })
    )
    repo.createRun(
      buildRunRecord({ runId: 'srun-wrapping', state: 'wrapping_up', createdAt: 1_300 })
    )
    repo.createRun(
      buildRunRecord({
        runId: 'srun-merge-ready',
        state: 'waiting_merge',
        worktree: {
          state: 'ready_for_merge',
          worktreePath: '/tmp/wt/ready',
          branchName: 'mico/subagent/ready',
          mergePolicy: 'manual'
        },
        createdAt: 1_400
      })
    )
    repo.createRun(
      buildRunRecord({ runId: 'srun-completed', state: 'completed', createdAt: 1_500 })
    )
    repo.createRun(
      buildRunRecord({
        runId: 'srun-other-session',
        sessionId: 'session-2',
        parentRunId: 'run-parent-2',
        state: 'running',
        createdAt: 1_600
      })
    )

    repo.enqueueSteering({
      id: 'steer-pending-1',
      runId: 'srun-running',
      message: 'Unsent steering before crash.',
      createdAt: 1_150
    })

    const recoveredSession1 = repo.recoverInterrupted('session-1', 20_000)
    expect(recoveredSession1.map((run) => run.runId)).toEqual([
      'srun-queued',
      'srun-running',
      'srun-approval',
      'srun-question',
      'srun-wrapping'
    ])
    for (const run of recoveredSession1) {
      expect(run.state).toBe('aborted')
      expect(run.finishedAt).toBe(20_000)
      expect(run.pendingApprovalId).toBeUndefined()
      expect(run.error).toContain('recovered on startup')
    }

    // Pending steering on recovered runs is expired so it is never replayed stale.
    expect(repo.consumePendingSteering('srun-running')).toEqual([])
    expect(
      database.connection
        .prepare("SELECT status FROM subagent_steering WHERE id = 'steer-pending-1'")
        .pluck()
        .get()
    ).toBe('expired')

    // waiting_merge, completed, and other-session runs remain intact.
    expect(repo.getRun('srun-merge-ready')?.state).toBe('waiting_merge')
    expect(repo.getRun('srun-merge-ready')?.worktree?.state).toBe('ready_for_merge')
    expect(repo.getRun('srun-completed')?.state).toBe('completed')
    expect(repo.getRun('srun-other-session')?.state).toBe('running')

    // Unscoped recovery handles remaining sessions cleanly.
    const recoveredAll = repo.recoverInterrupted(undefined, 21_000)
    expect(recoveredAll.map((run) => run.runId)).toEqual(['srun-other-session'])
  })

  it('user loads worker history when the stored CAS blob is tampered with, then digest verification fails closed', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database, 'session-1', 'run-parent-1')
    const { repo } = createRepoFixture(database)

    repo.createRun(
      buildRunRecord({ runId: 'srun-tamper' }),
      buildHistorySnapshot({ runId: 'srun-tamper' })
    )

    const digestRow = database.connection
      .prepare<[string], { history_blob_digest: string }>(
        'SELECT history_blob_digest FROM subagent_runs WHERE id = ?'
      )
      .get('srun-tamper')
    expect(digestRow?.history_blob_digest).toBeDefined()

    database.connection
      .prepare(
        "UPDATE blobs SET payload = CAST('{\"tampered\":true}' AS BLOB), compression = 'none' WHERE digest = ?"
      )
      .run(digestRow!.history_blob_digest)

    expect(() => repo.loadWorkerHistory('srun-tamper')).toThrow(/digest/i)
  })

  it('user saves a run when isolationMode is shared-workspace, then SQLite persists and reloads it cleanly', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database, 'session-1', 'run-parent-1')
    const { repo } = createRepoFixture(database)

    const sharedRun = buildRunRecord({
      runId: 'srun-shared-ws',
      role: 'coder',
      isolationMode: 'shared-workspace',
      sandboxMode: 'workspace-write',
      worktree: undefined
    })

    repo.createRun(sharedRun, buildHistorySnapshot({ runId: 'srun-shared-ws' }))

    const loaded = repo.getRun('srun-shared-ws')
    expect(loaded).toBeDefined()
    expect(SubagentRunRecordSchema.safeParse(loaded).success).toBe(true)
    expect(loaded).toMatchObject({
      runId: 'srun-shared-ws',
      role: 'coder',
      isolationMode: 'shared-workspace',
      sandboxMode: 'workspace-write'
    })
    expect(loaded?.worktree).toBeUndefined()
  })

  it('user saves a run when bound to a task node, then taskNodeId survives SQLite restarts', async () => {
    const dir = await createTemporaryWorkspace('mico-subagent-task-node-')
    const firstDb = await openSessionDatabase(dir)
    seedSessionAndParentRun(firstDb, 'session-1', 'run-parent-1')
    const { repo: firstRepo } = createRepoFixture(firstDb)

    const boundRun = buildRunRecord({
      runId: 'srun-dag-node',
      role: 'coder',
      taskNodeId: 'node-impl-1',
      isolationMode: 'shared-workspace',
      worktree: undefined
    })
    firstRepo.createRun(boundRun)
    firstDb.close()

    const reopenedDb = await openSessionDatabase(dir)
    const { repo: reopenedRepo } = createRepoFixture(reopenedDb)
    const reloaded = reopenedRepo.getRun('srun-dag-node')
    expect(reloaded).not.toBeNull()
    expect(SubagentRunRecordSchema.parse(reloaded)).toMatchObject({
      runId: 'srun-dag-node',
      taskNodeId: 'node-impl-1'
    })
  })

  it('user dispatches a shared-workspace task worker when upgrading from 0012, then run record and history persist cleanly', async () => {
    const dir = await createTemporaryWorkspace('mico-subagent-upgrade-0012-')
    const preUpgrade = new Database(join(dir, 'sessions.db'))
    try {
      preUpgrade.pragma('foreign_keys = ON')
      preUpgrade.exec(
        'CREATE TABLE session_schema_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)'
      )
      const mark = preUpgrade.prepare('INSERT INTO session_schema_migrations VALUES (?, 1)')
      const end = sessionMigrations.findIndex(({ id }) => id === '0012_subagent_parent_wait')
      for (const migration of sessionMigrations.slice(0, end + 1)) {
        preUpgrade.exec(migration.sql)
        migration.afterSql?.(preUpgrade)
        mark.run(migration.id)
      }
      preUpgrade.exec(`
        INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at)
          VALUES ('session-1', 'Pre-0013 Session', 1000, 1000, 1000);
        INSERT INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
          VALUES ('turn-run-parent-1', 'session-1', 'main', 1, 1, 1000);
        INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at)
          VALUES ('run-parent-1', 'session-1', 'main', 'turn-run-parent-1', 1, 'req-run-parent-1', 'running', 1000);
        INSERT INTO subagent_runs (
          id, session_id, branch_id, parent_run_id, worker_id, role, task, state,
          context_mode, isolation_mode, max_steps, max_tool_calls, max_input_tokens,
          timeout_ms, created_tx, updated_tx, created_at, updated_at
        ) VALUES (
          'srun-legacy', 'session-1', 'main', 'run-parent-1', 'worker-legacy', 'coder',
          'Legacy worktree task', 'completed', 'fresh', 'worktree',
          8, 24, 48000, 120000, 1, 1, 1000, 1000
        );
      `)
      const legacyHistory = {
        ...buildHistorySnapshot({ runId: 'srun-legacy' }),
        workerId: 'worker-legacy',
        outputFormat: undefined,
        effectiveContextMode: 'fresh'
      }
      const blobs = new CasBlobStore(preUpgrade)
      const history = blobs.putText(JSON.stringify(legacyHistory), { encoding: 'json', txId: 1 })
      preUpgrade
        .prepare(
          "UPDATE subagent_runs SET effective_context_mode = 'fresh', history_blob_digest = ? WHERE id = 'srun-legacy'"
        )
        .run(history.digest)
      preUpgrade.exec(`
        INSERT INTO subagent_events (id, subagent_run_id, session_id, seq, kind, state, worker_id, role, created_at)
        VALUES ('event-legacy', 'srun-legacy', 'session-1', 1, 'completed', 'completed', 'worker-legacy', 'coder', 1000);
      `)
    } finally {
      preUpgrade.close()
    }

    const upgradedDb = await openSessionDatabase(dir)
    const { repo } = createRepoFixture(upgradedDb)
    expect(repo.loadWorkerHistory('srun-legacy')).toStrictEqual(
      buildHistorySnapshot({ runId: 'srun-legacy' })
    )
    expect(repo.listEvents('srun-legacy')).toEqual([
      {
        id: 'event-legacy',
        runId: 'srun-legacy',
        sessionId: 'session-1',
        kind: 'completed',
        state: 'completed',
        role: 'coder',
        timestamp: 1000
      }
    ])
    const newRun = buildRunRecord({
      runId: 'srun-post-upgrade',
      role: 'coder',
      taskNodeId: 'task-node-1',
      isolationMode: 'shared-workspace',
      worktree: undefined
    })
    const history = buildHistorySnapshot({
      runId: 'srun-post-upgrade'
    })

    repo.createRun(newRun, history)

    expect(SubagentRunRecordSchema.parse(repo.getRun('srun-post-upgrade'))).toEqual(newRun)
    expect(repo.loadWorkerHistory('srun-post-upgrade')).toEqual(history)
    expect(repo.getRun('srun-legacy')).toMatchObject({
      runId: 'srun-legacy',
      contextMode: 'isolated',
      effectiveContextMode: 'isolated',
      isolationMode: 'worktree'
    })
  })

  it('user persists forked worker history when sibling runs share fork context, then blobs deduplicate and cascade cleanly on session deletion', async () => {
    const database = await openSessionDatabase()
    seedSessionAndParentRun(database, 'session-1', 'run-parent-1')
    const { repo, eventLog } = createRepoFixture(database)

    const sharedForkPrefix = [
      {
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'Parent conversation context '.repeat(120) }]
      },
      {
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: 'Architectural survey '.repeat(120) }]
      }
    ]
    const sharedForkTools: SubagentWorkerHistorySnapshot['forkTools'] = [
      {
        name: 'Read',
        description: 'Read workspace file '.repeat(40),
        inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } }
      },
      {
        name: 'Grep',
        description: 'Search workspace '.repeat(40),
        inputSchema: { type: 'object', properties: { pattern: { type: 'string' } } }
      }
    ]

    const firstHistory = buildHistorySnapshot({
      runId: 'srun-fork-1',
      effectiveContextMode: 'fork',
      forkPrefix: sharedForkPrefix,
      forkTools: sharedForkTools,
      forkSessionId: 'session-1',
      forkInputBudgetTokens: 32_000
    })
    const secondHistory = buildHistorySnapshot({
      runId: 'srun-fork-2',
      effectiveContextMode: 'fork',
      forkPrefix: [...sharedForkPrefix],
      forkTools: [...sharedForkTools],
      forkSessionId: 'session-1',
      forkInputBudgetTokens: 32_000
    })

    repo.createRun(buildRunRecord({ runId: 'srun-fork-1', contextMode: 'fork' }), firstHistory)
    repo.createRun(buildRunRecord({ runId: 'srun-fork-2', contextMode: 'fork' }), secondHistory)

    // Progress updates and settlement append worker messages without duplicating forkPrefix/forkTools blobs.
    const progressedMessages = [
      ...firstHistory.messages,
      { role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Step 2 progress' }] }
    ]
    repo.updateRunProgress('srun-fork-1', {
      state: 'running',
      updatedAt: 2_000,
      history: { ...firstHistory, messages: progressedMessages, updatedAt: 2_000 }
    })
    const settledMessages = [
      ...progressedMessages,
      { role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Final report' }] }
    ]
    repo.settleRun('srun-fork-1', {
      state: 'completed',
      effectiveContextMode: 'fork',
      budget: {
        stepsUsed: 2,
        maxSteps: 8,
        toolCallsUsed: 1,
        maxToolCalls: 24,
        inputTokensUsed: 4_000,
        maxInputTokens: 48_000,
        elapsedMs: 500,
        timeoutMs: 120_000
      },
      usage: {
        inputTokens: 4_000,
        cachedInputTokens: 3_500,
        cacheWriteTokens: 0,
        outputTokens: 300,
        reasoningTokens: 0,
        totalTokens: 4_300,
        stepsWithUsage: 2
      },
      summary: 'Completed forked analysis',
      finishedAt: 3_000,
      updatedAt: 3_000,
      history: { ...firstHistory, messages: settledMessages, updatedAt: 3_000 }
    })

    // Stored envelope is compact v2 split-CAS (no inline forkPrefix/forkTools duplication).
    const rawEnvelopeRow = database.connection
      .prepare<[string], { history_blob_digest: string }>(
        'SELECT history_blob_digest FROM subagent_runs WHERE id = ?'
      )
      .get('srun-fork-1')
    const rawEnvelopeJson = eventLog.blobs.getText(rawEnvelopeRow!.history_blob_digest)!
    expect(JSON.parse(rawEnvelopeJson)).toMatchObject({
      historyFormatVersion: 2,
      forkPrefixBlobDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      forkToolsBlobDigest: expect.stringMatching(/^[a-f0-9]{64}$/)
    })

    // Internal fork handles are never exposed via ArtifactHandleStore.
    const forkPins = database.connection
      .prepare<[], { handle: string }>(
        "SELECT handle FROM artifact_handles WHERE session_id = 'session-1' AND kind = 'subagent_fork_context'"
      )
      .all()
    expect(forkPins).toHaveLength(2)
    for (const pin of forkPins) {
      expect(eventLog.artifacts.has('session-1', pin.handle)).toBe(false)
      expect(eventLog.artifacts.get('session-1', pin.handle)).toBeUndefined()
    }

    // Both sibling runs hydrate full forkPrefix, forkTools, and messages identically.
    expect(repo.loadWorkerHistory('srun-fork-1')).toEqual({
      ...firstHistory,
      messages: settledMessages,
      updatedAt: 3_000
    })
    expect(repo.loadWorkerHistory('srun-fork-2')).toEqual(secondHistory)

    // Reject unversioned histories outside the upgrade transaction.
    const unversioned = eventLog.blobs.putJson({
      runId: 'srun-fork-2',
      role: 'explorer',
      effectiveContextMode: 'fork',
      forkPrefix: [{ role: 'user', parts: [{ type: 'text', text: 'Legacy inline fork' }] }],
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Legacy task' }] }],
      updatedAt: 1_500
    })
    database.connection
      .prepare('UPDATE subagent_runs SET history_blob_digest = ? WHERE id = ?')
      .run(unversioned.digest, 'srun-fork-2')
    expect(() => repo.loadWorkerHistory('srun-fork-2')).toThrow(/historyFormatVersion/)

    // Cascading session deletion releases every envelope AND shared forkPrefix/forkTools pin cleanly.
    database.connection.prepare("DELETE FROM sessions WHERE id = 'session-1'").run()
    eventLog.blobs.pruneUnreferenced()
    expect(database.connection.prepare('SELECT COUNT(*) AS count FROM blobs').get()).toEqual({
      count: 0
    })
  })
})
