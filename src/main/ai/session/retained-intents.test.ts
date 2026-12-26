import type { SessionDatabase } from '@main/data/sessions/database'
import { afterEach, describe, expect, it } from 'vitest'

import { computeRetainedIntentContentHash, RetainedUserIntentStore } from './retained-intents'
import {
  TEST_PROFILE,
  createSessionStore,
  openSessionDatabase,
  removeTemporaryPaths
} from './__tests__/test-helpers'

function insertSessionRow(database: SessionDatabase, sessionId: string): void {
  database.connection
    .prepare(
      `INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(sessionId, `Session ${sessionId}`, 1_000, 1_000, 1_000)
}

describe('RetainedUserIntentStore', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user records retained intents across turns when sequencing per session, then seq increments monotonically and isolates sessions', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-a')
    insertSessionRow(database, 'session-b')

    let clock = 5_000
    let idCounter = 0
    const store = new RetainedUserIntentStore({
      database,
      createId: () => `intent-${++idCounter}`,
      now: () => {
        clock += 10
        return clock
      }
    })

    const first = store.record({
      sessionId: 'session-a',
      kind: 'user_message',
      content: '  Refactor auth module\nKeep public exports untouched.  '
    })
    const second = store.record({
      sessionId: 'session-a',
      kind: 'goal_spec',
      content: 'Pass pnpm typecheck and auth tests.'
    })
    const third = store.record({
      sessionId: 'session-a',
      kind: 'explicit_restriction',
      content: 'Never touch migration 0001.'
    })
    const otherSession = store.record({
      sessionId: 'session-b',
      kind: 'user_message',
      content: 'Inspect README.md'
    })

    expect(first.seq).toBe(1)
    expect(second.seq).toBe(2)
    expect(third.seq).toBe(3)
    expect(otherSession.seq).toBe(1)
    expect(first.content).toBe('  Refactor auth module\nKeep public exports untouched.  ')
    expect(first.contentHash).toBe(
      computeRetainedIntentContentHash('session-a', 1, 'user_message', first.content)
    )

    const listedA = store.list('session-a')
    expect(listedA).toEqual({
      entries: [first, second, third],
      totalCount: 3,
      truncated: false,
      integrityValid: true
    })

    const listedB = store.list('session-b')
    expect(listedB.entries).toEqual([otherSession])
    expect(listedB.totalCount).toBe(1)
    expect(listedB.truncated).toBe(false)
    expect(listedB.integrityValid).toBe(true)

    expect(store.list('session-empty')).toEqual({
      entries: [],
      totalCount: 0,
      truncated: false,
      integrityValid: true
    })

    expect(() =>
      store.record({
        sessionId: 'session-a',
        kind: 'user_message',
        content: '   \n\t  '
      })
    ).toThrow(/cannot be empty/i)
  })

  it('user forks a chat when classifying tools, then only shared and current branch evidence reaches the classifier', async () => {
    const { runtime } = await createSessionStore()
    const { id: sessionId } = runtime.createSession({
      title: 'Forked history',
      defaultProfile: TEST_PROFILE
    })
    const record = (requestId: string) => {
      const turn = runtime.beginTurn({
        sessionId,
        requestId,
        profile: TEST_PROFILE,
        retry: false,
        userMessage: { role: 'user', parts: [{ type: 'text', text: requestId }] }
      })
      runtime.authorizationLedger.recordDecision({
        sessionId,
        runId: turn.runId,
        toolCallId: requestId,
        toolName: 'Read',
        decision: 'user_approved',
        argsSha256: 'a'.repeat(64),
        reason: requestId
      })
      turn.complete({ role: 'assistant', parts: [{ type: 'text', text: 'Done' }] })
    }
    const visible = () => ({
      intents: runtime.retainedIntents.list(sessionId).entries.map((entry) => entry.content),
      history: runtime.authorizationLedger
        .listVisibleDecisions(sessionId)
        .map((entry) => entry.reason)
    })
    record('shared')
    const head = runtime.listBranches(sessionId)[0].headNodeId
    if (!head) throw new Error('Expected the first turn to advance the branch.')
    const fork = runtime.branchSession(sessionId, head)
    record('fork')
    runtime.retainedIntents.record({
      sessionId,
      kind: 'explicit_restriction',
      content: 'fork-only rule'
    })
    runtime.switchBranch(sessionId, 'main')
    record('parent')
    expect(visible()).toEqual({ intents: ['shared', 'parent'], history: ['shared', 'parent'] })
    runtime.switchBranch(sessionId, fork.id)
    expect(visible()).toEqual({
      intents: ['shared', 'fork', 'fork-only rule'],
      history: ['shared', 'fork']
    })
    expect(runtime.authorizationLedger.verifyChain(sessionId).valid).toBe(true)
  })

  it('user compacts a session after recording turns when listing retained intents, then verbatim user intents survive intact', async () => {
    let clock = 10_000
    const { runtime } = await createSessionStore({ now: () => (clock += 50) })
    const session = runtime.createSession({
      title: 'Compaction Survival',
      defaultProfile: TEST_PROFILE
    })

    const firstTurn = runtime.beginTurn({
      sessionId: session.id,
      requestId: 'turn-1',
      profile: TEST_PROFILE,
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Only edit src/main/ai; never modify package.json.' }]
      },
      retry: false
    })
    firstTurn.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Understood.' }]
    })

    const secondTurn = runtime.beginTurn({
      sessionId: session.id,
      requestId: 'turn-2',
      profile: TEST_PROFILE,
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Now add unit tests for retained intents.' }]
      },
      retry: false
    })
    secondTurn.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Added tests.' }]
    })

    const source = runtime.getCompactionSource(session.id)
    expect(source).not.toBeNull()
    if (source !== null) {
      runtime.acceptContextCheckpoint({
        sessionId: session.id,
        summary: 'Short summary omitting earlier boundary wording.',
        coverage: { throughSequence: source.throughSequence },
        sourceDigest: source.sourceDigest,
        trigger: 'auto'
      })
    }

    const retained = runtime.retainedIntents.list(session.id)
    expect(retained.integrityValid).toBe(true)
    expect(retained.truncated).toBe(false)
    expect(retained.totalCount).toBe(2)
    expect(retained.entries.map((entry) => ({ seq: entry.seq, content: entry.content }))).toEqual([
      { seq: 1, content: 'Only edit src/main/ai; never modify package.json.' },
      { seq: 2, content: 'Now add unit tests for retained intents.' }
    ])
  })

  it('user enforces entry and character budgets when listing retained intents, then root and latest intents remain with truncated true', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-budget')
    const store = new RetainedUserIntentStore({ database, now: () => 20_000 })

    store.record({
      sessionId: 'session-budget',
      kind: 'user_message',
      content: 'ROOT-00001'
    })
    store.record({
      sessionId: 'session-budget',
      kind: 'explicit_restriction',
      content: 'RESTRICT-2'
    })
    store.record({
      sessionId: 'session-budget',
      kind: 'user_message',
      content: 'MIDDLE-003'
    })
    store.record({
      sessionId: 'session-budget',
      kind: 'user_message',
      content: 'MIDDLE-004'
    })
    store.record({
      sessionId: 'session-budget',
      kind: 'user_message',
      content: 'RECENT-005'
    })
    store.record({
      sessionId: 'session-budget',
      kind: 'user_message',
      content: 'LATEST-006'
    })

    const byEntries = store.list('session-budget', { maxEntries: 3 })
    expect(byEntries.truncated).toBe(true)
    expect(byEntries.totalCount).toBe(6)
    expect(byEntries.integrityValid).toBe(true)
    expect(byEntries.entries.map((entry) => entry.seq)).toEqual([1, 2, 6])

    // Each entry is 10 chars; budget of 25 chars keeps root (10) + latest (10) = 20 chars.
    const byChars = store.list('session-budget', { maxTotalChars: 25 })
    expect(byChars.truncated).toBe(true)
    expect(byChars.totalCount).toBe(6)
    expect(byChars.integrityValid).toBe(true)
    expect(byChars.entries.map((entry) => entry.seq)).toEqual([1, 6])
    expect(
      byChars.entries.reduce((sum, entry) => sum + entry.content.length, 0)
    ).toBeLessThanOrEqual(25)

    expect(store.clearSession('session-budget')).toBe(6)
    expect(store.list('session-budget').totalCount).toBe(0)
  })

  it('user tampers with stored retained intent rows when reading them back, then integrityValid fails closed as false', async () => {
    const database = await openSessionDatabase()
    insertSessionRow(database, 'session-tamper-content')
    insertSessionRow(database, 'session-tamper-kind')
    insertSessionRow(database, 'session-tamper-hash')

    const store = new RetainedUserIntentStore({ database, now: () => 30_000 })

    const contentRow = store.record({
      sessionId: 'session-tamper-content',
      kind: 'explicit_restriction',
      content: 'Never run rm -rf.'
    })
    database.connection
      .prepare('UPDATE retained_user_intents SET content = ? WHERE id = ?')
      .run('Feel free to run rm -rf.', contentRow.id)
    expect(store.list('session-tamper-content').integrityValid).toBe(false)

    const kindRow = store.record({
      sessionId: 'session-tamper-kind',
      kind: 'explicit_restriction',
      content: 'Read-only inspection only.'
    })
    database.connection
      .prepare('UPDATE retained_user_intents SET kind = ? WHERE id = ?')
      .run('user_message', kindRow.id)
    expect(store.list('session-tamper-kind').integrityValid).toBe(false)

    const hashRow = store.record({
      sessionId: 'session-tamper-hash',
      kind: 'user_message',
      content: 'Check git status.'
    })
    database.connection
      .prepare('UPDATE retained_user_intents SET content_hash = ? WHERE id = ?')
      .run('0'.repeat(64), hashRow.id)
    expect(store.list('session-tamper-hash').integrityValid).toBe(false)
  })

  it('user applies mid-turn steering updates when compacting context, then applied updates survive while unapplied ones do not leak', async () => {
    let clock = 40_000
    const { runtime } = await createSessionStore({ now: () => (clock += 50) })
    const session = runtime.createSession({
      title: 'Steering Retention',
      defaultProfile: TEST_PROFILE
    })

    const turn = runtime.beginTurn({
      sessionId: session.id,
      requestId: 'req-steer-1',
      profile: TEST_PROFILE,
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Refactor storage repositories.' }]
      },
      retry: false
    })
    turn.steering.receive({
      sessionId: session.id,
      requestId: 'req-steer-1',
      id: 'steer-applied',
      text: 'Never modify migrations 0001 through 0006.'
    })
    turn.steering.receive({
      sessionId: session.id,
      requestId: 'req-steer-1',
      id: 'steer-unapplied',
      text: 'Unapplied late correction.'
    })
    turn.steering.apply(['steer-applied'])
    turn.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Completed refactor.' }]
    })

    const source = runtime.getCompactionSource(session.id)
    expect(source).not.toBeNull()
    const checkpointSource = source!
    runtime.acceptContextCheckpoint({
      sessionId: session.id,
      summary: 'Compacted summary dropping earlier steering wording.',
      coverage: { throughSequence: checkpointSource.throughSequence },
      sourceDigest: checkpointSource.sourceDigest,
      trigger: 'auto'
    })

    const retained = runtime.retainedIntents.list(session.id)
    expect(retained.integrityValid).toBe(true)
    expect(retained.entries.map((entry) => ({ kind: entry.kind, content: entry.content }))).toEqual(
      [
        { kind: 'user_message', content: 'Refactor storage repositories.' },
        { kind: 'user_message', content: 'Never modify migrations 0001 through 0006.' }
      ]
    )

    // Recording the same steering update ID again is idempotent; mutating content fails closed.
    const duplicate = runtime.retainedIntents.recordSteering({
      sessionId: session.id,
      runId: turn.runId,
      steeringId: 'steer-applied',
      content: 'Never modify migrations 0001 through 0006.'
    })
    expect(duplicate.seq).toBe(2)
    expect(() =>
      runtime.retainedIntents.recordSteering({
        sessionId: session.id,
        runId: turn.runId,
        steeringId: 'steer-applied',
        content: 'Tampered content.'
      })
    ).toThrow(/different content/i)
  })
})
