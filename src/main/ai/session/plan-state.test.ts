import type { ChatMessage, TaskProgress } from '@mico/coding-agent/contracts'
import {
  MAX_PLAN_CONSTRAINTS,
  MAX_PLAN_FOLDS,
  SessionPlanStateSchema
} from '@shared/ipc/schemas/plan-state'
import { afterEach, describe, expect, it } from 'vitest'
import { getSessionPlanState } from './plan-state'
import { SqliteSessionStore } from './sqlite-session-store'
import {
  createSessionStore,
  createTemporaryWorkspace,
  openSessionDatabase,
  removeTemporaryPaths,
  TEST_PROFILE
} from './test-helpers'

const userMessage: ChatMessage = {
  role: 'user',
  parts: [{ type: 'text', text: 'Track the plan and governance state.' }]
}
const assistantMessage: ChatMessage = {
  role: 'assistant',
  parts: [{ type: 'text', text: 'Plan state recorded.' }]
}

afterEach(removeTemporaryPaths)

async function createTempSession(prefix = 'mico-plan-state-') {
  let nextId = 0
  let clock = 1_000
  const directory = await createTemporaryWorkspace(prefix)
  const { database, runtime: store } = await createSessionStore({
    directory,
    createId: () => `id-${++nextId}`,
    now: () => ++clock
  })
  const session = store.createSession({
    title: 'Plan State Session',
    defaultProfile: TEST_PROFILE
  })
  return { directory, database, store, session }
}

describe('SessionPlanState', () => {
  it('user inspects plan state when a session is empty, then empty graph, null progress, and clean taint return', async () => {
    const { store, session } = await createTempSession('mico-plan-empty-')

    const state = store.getSessionPlanState(session.id)

    expect(state).toEqual({
      sessionId: session.id,
      taskGraph: { graphRevision: 0, nodes: [] },
      taskProgress: null,
      constraints: [],
      folds: [],
      taint: {
        privateDataRead: false,
        untrustedExternalIngested: false
      }
    })
    expect(SessionPlanStateSchema.parse(state)).toEqual(state)
  })

  it('user inspects plan state when all five stores are populated, then persisted state validates and reloads intact', async () => {
    const { directory, database, store, session } = await createTempSession('mico-plan-populated-')

    const graphUpdate = await store.getTaskGraphStore(session.id).update({
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'schema',
          title: 'Define plan state schema',
          status: 'verified',
          scopeFiles: ['src/shared/ipc/schemas/plan-state.ts'],
          acceptanceCheck: 'pnpm run typecheck:node',
          evidenceReceiptId: 'rcpt-typecheck-1',
          attemptCount: 1
        },
        {
          nodeId: 'service',
          title: 'Implement read-only plan state service',
          status: 'in_progress',
          dependsOn: ['schema'],
          scopeFiles: ['src/main/ai/session/plan-state.ts'],
          notes: 'Reuse durable SQLite session stores.'
        }
      ]
    })
    expect(graphUpdate.ok).toBe(true)

    const taskProgress: TaskProgress = {
      goal: 'Expose durable session plan and governance state',
      completed: ['Defined plan-state Zod schema'],
      next: ['Add SQLite aggregation tests'],
      blockers: ['Waiting on renderer panel integration'],
      planRevision: 2,
      replanCount: 0,
      protectedScope: ['src/shared/ipc/schemas/plan-state.ts']
    }
    const progressJson = JSON.stringify(taskProgress)
    const run = store.beginTurn({
      sessionId: session.id,
      requestId: 'plan-turn-1',
      userMessage,
      profile: TEST_PROFILE,
      retry: false
    })
    run.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-progress-1',
            toolName: 'RecordTaskProgress',
            argumentsJson: progressJson
          }
        ]
      }
    })
    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-progress-1',
        toolName: 'RecordTaskProgress',
        output: progressJson,
        isError: false
      },
      trace: {
        toolCallId: 'call-progress-1',
        toolName: 'RecordTaskProgress',
        input: taskProgress,
        output: progressJson,
        isError: false,
        startedAt: 100,
        finishedAt: 120
      }
    })
    run.complete(assistantMessage)

    const primaryConstraint = store.recordConstraint({
      sessionId: session.id,
      kind: 'safety_rule',
      content: 'Never mutate vendored files in tools/',
      priority: 200
    })
    const replacedConstraint = store.recordConstraint({
      sessionId: session.id,
      kind: 'style_rule',
      content: 'Use Zod schemas',
      priority: 100
    })
    const activeReplacement = store.supersedeConstraint(session.id, replacedConstraint.id, {
      content: 'Use strict Zod schemas with no Node builtins'
    })
    const revokedConstraint = store.recordConstraint({
      sessionId: session.id,
      kind: 'temporary_rule',
      content: 'Temporary rule to revoke',
      priority: 50
    })
    expect(store.revokeConstraint(session.id, revokedConstraint.id)).toBe(true)

    const activeFold = store.recordContextFold({
      sessionId: session.id,
      runId: run.runId,
      startSequence: 1,
      endSequence: 3,
      summary: 'Folded initial schema inspection reads.',
      retainedHandles: ['handle-aaaaaaaaaaaaaaaa', 'handle-bbbbbbbbbbbbbbbb'],
      estimatedSavedTokens: 1_450
    })
    const revertedFold = store.recordContextFold({
      sessionId: session.id,
      runId: run.runId,
      startSequence: 4,
      endSequence: 5,
      summary: 'Fold later reverted.',
      retainedHandles: ['handle-cccccccccccccccc'],
      estimatedSavedTokens: 400
    })
    expect(store.revertContextFold(session.id, revertedFold.id)).toBe(true)

    store.recordSessionTaint(session.id, {
      privateDataRead: true,
      untrustedExternalIngested: true
    })

    // Close and reopen SQLite from disk to prove full persistence across restarts.
    database.close()
    const reopenedDb = await openSessionDatabase(directory)
    const reopenedStore = new SqliteSessionStore({ database: reopenedDb })

    const state = reopenedStore.getSessionPlanState(session.id)
    const validated = SessionPlanStateSchema.parse(state)

    expect(validated).toEqual({
      sessionId: session.id,
      taskGraph: {
        graphRevision: 1,
        nodes: [
          {
            nodeId: 'schema',
            title: 'Define plan state schema',
            status: 'verified',
            dependsOn: [],
            scopeFiles: ['src/shared/ipc/schemas/plan-state.ts'],
            acceptanceCheck: 'pnpm run typecheck:node',
            evidenceReceiptId: 'rcpt-typecheck-1',
            attemptCount: 1
          },
          {
            nodeId: 'service',
            title: 'Implement read-only plan state service',
            status: 'in_progress',
            dependsOn: ['schema'],
            scopeFiles: ['src/main/ai/session/plan-state.ts'],
            attemptCount: 0,
            notes: 'Reuse durable SQLite session stores.'
          }
        ]
      },
      taskProgress,
      constraints: [
        {
          id: primaryConstraint.id,
          kind: 'safety_rule',
          content: 'Never mutate vendored files in tools/',
          createdAt: primaryConstraint.createdAt
        },
        {
          id: activeReplacement.id,
          kind: 'style_rule',
          content: 'Use strict Zod schemas with no Node builtins',
          createdAt: activeReplacement.createdAt
        }
      ],
      folds: [
        {
          id: activeFold.id,
          summary: 'Folded initial schema inspection reads.',
          startSequence: 1,
          endSequence: 3,
          estimatedSavedTokens: 1_450,
          retainedHandlesCount: 2,
          createdAt: activeFold.createdAt
        }
      ],
      taint: {
        privateDataRead: true,
        untrustedExternalIngested: true
      }
    })
  })

  it('user inspects plan state when over fifty constraints and folds exist, then each list caps at fifty entries', async () => {
    const { store, session } = await createTempSession('mico-plan-caps-')

    for (let index = 1; index <= 55; index++) {
      store.recordConstraint({
        sessionId: session.id,
        content: `Constraint ${index}`,
        priority: 1_000 - index
      })
      store.recordContextFold({
        sessionId: session.id,
        startSequence: index,
        endSequence: index,
        summary: `Fold ${index}`,
        retainedHandles: index % 2 === 0 ? [`handle-${index}`] : [],
        estimatedSavedTokens: index * 10
      })
    }

    const state = store.getSessionPlanState(session.id)

    expect(SessionPlanStateSchema.parse(state)).toEqual(state)
    expect(state.constraints).toHaveLength(MAX_PLAN_CONSTRAINTS)
    expect(state.constraints[0]?.content).toBe('Constraint 1')
    expect(state.constraints[MAX_PLAN_CONSTRAINTS - 1]?.content).toBe('Constraint 50')
    expect(state.folds).toHaveLength(MAX_PLAN_FOLDS)
    expect(state.folds[0]?.summary).toBe('Fold 1')
    expect(state.folds[MAX_PLAN_FOLDS - 1]?.summary).toBe('Fold 50')
  })

  it('user inspects plan state when switching branches, then graph, constraints, and folds match the active branch', async () => {
    const { database, store, session } = await createTempSession('mico-plan-branches-')

    const firstRun = store.startTurn({
      sessionId: session.id,
      requestId: 'branch-turn-1',
      userMessage,
      profile: TEST_PROFILE
    })
    store.finishRun(firstRun.runId, { status: 'completed', assistant: assistantMessage })

    const seededGraph = await store.getTaskGraphStore(session.id).update({
      expectedGraphRevision: 0,
      upsertNodes: [{ nodeId: 'main-step', title: 'Main branch step' }]
    })
    expect(seededGraph.ok).toBe(true)

    store.recordConstraint({
      sessionId: session.id,
      content: 'Main branch constraint'
    })
    store.recordContextFold({
      sessionId: session.id,
      startSequence: 1,
      endSequence: 2,
      summary: 'Main branch fold',
      retainedHandles: ['handle-main-1'],
      estimatedSavedTokens: 300
    })

    const forkNode = database.connection
      .prepare<[string], { id: string }>(
        'SELECT id FROM session_nodes WHERE session_id = ? ORDER BY session_sequence DESC LIMIT 1'
      )
      .get(session.id)
    if (!forkNode) throw new Error('Expected a session node to fork from.')

    store.branchSession(session.id, forkNode.id, { name: 'experiment', activate: true })

    const branchGraph = await store.getTaskGraphStore(session.id).update({
      expectedGraphRevision: 1,
      upsertNodes: [
        { nodeId: 'branch-step', title: 'Experiment branch step', dependsOn: ['main-step'] }
      ]
    })
    expect(branchGraph.ok).toBe(true)

    const inheritedConstraints = store.listConstraints(session.id)
    expect(store.revokeConstraint(session.id, inheritedConstraints[0].id)).toBe(true)
    store.recordContextFold({
      sessionId: session.id,
      startSequence: 1,
      endSequence: 2,
      summary: 'Experiment branch fold',
      retainedHandles: [],
      estimatedSavedTokens: 120
    })

    const branchState = store.getSessionPlanState(session.id)
    expect(branchState.taskGraph.nodes.map((node) => node.nodeId)).toEqual([
      'main-step',
      'branch-step'
    ])
    expect(branchState.constraints).toEqual([])
    expect(branchState.folds.map((fold) => fold.summary)).toEqual(['Experiment branch fold'])

    store.switchBranch(session.id, 'main')
    const mainState = store.getSessionPlanState(session.id)
    expect(mainState.taskGraph.nodes.map((node) => node.nodeId)).toEqual(['main-step'])
    expect(mainState.constraints.map((item) => item.content)).toEqual(['Main branch constraint'])
    expect(mainState.folds.map((fold) => fold.summary)).toEqual(['Main branch fold'])
  })

  it('user inspects plan state when taint is absent, then both taint flags default to false', async () => {
    const { store, session } = await createTempSession('mico-plan-fallback-')

    const fallbackState = getSessionPlanState(
      {
        taskGraph: store.taskGraph,
        readTaskProgress: (id) => store.readTaskProgress(id),
        listConstraints: (id, options) => store.listConstraints(id, options),
        listContextFolds: (id, options) => store.listContextFolds(id, options),
        readSessionTaint: () => null
      },
      session.id
    )

    expect(fallbackState.taint).toEqual({
      privateDataRead: false,
      untrustedExternalIngested: false
    })
  })

  it('user requests plan state when the session does not exist, then an error is thrown', async () => {
    const { store } = await createTempSession('mico-plan-missing-')

    expect(() => store.getSessionPlanState('missing-session-id')).toThrow(/Session does not exist/i)
  })
})
