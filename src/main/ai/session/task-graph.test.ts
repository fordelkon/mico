import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SessionDatabase } from '@main/data/sessions/database'
import { afterEach, describe, expect, it } from 'vitest'

import { SessionTaskGraphStore } from './planning/task-graph'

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

describe('SessionTaskGraphStore', () => {
  it('user updates a task DAG across process restarts when reopening SQLite, then nodes, edges, and graphRevision persist intact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-task-graph-'))
    temporaryDirs.push(dir)

    const firstDb = await createDatabase(dir)
    insertSession(firstDb, 'sess-1')
    const store = new SessionTaskGraphStore({ database: firstDb, now: () => 1_000 })

    expect(store.read('sess-1', 'main')).toEqual({ graphRevision: 0, nodes: [] })

    const firstUpdate = store.update('sess-1', 'main', {
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'schema',
          title: 'Create migration schema',
          status: 'verified',
          scopeFiles: ['src/migrations.ts'],
          acceptanceCheck: 'pnpm test migrations',
          evidenceReceiptId: 'rcpt-mig-1',
          attemptCount: 1
        },
        {
          nodeId: 'store',
          title: 'Implement store',
          status: 'pending',
          dependsOn: ['schema'],
          scopeFiles: ['src/store.ts'],
          acceptanceCheck: 'pnpm test store'
        }
      ]
    })
    expect(firstUpdate.ok).toBe(true)
    expect(firstUpdate.ok ? firstUpdate.readyNodeIds : []).toEqual(['store'])

    firstDb.close()

    const reopenedDb = await createDatabase(dir)
    const reopenedStore = new SessionTaskGraphStore({ database: reopenedDb, now: () => 2_000 })
    const snapshot = reopenedStore.read('sess-1', 'main')

    expect(snapshot.graphRevision).toBe(1)
    expect(snapshot.nodes).toEqual([
      {
        nodeId: 'schema',
        title: 'Create migration schema',
        status: 'verified',
        dependsOn: [],
        scopeFiles: ['src/migrations.ts'],
        acceptanceCheck: 'pnpm test migrations',
        evidenceReceiptId: 'rcpt-mig-1',
        attemptCount: 1
      },
      {
        nodeId: 'store',
        title: 'Implement store',
        status: 'pending',
        dependsOn: ['schema'],
        scopeFiles: ['src/store.ts'],
        acceptanceCheck: 'pnpm test store',
        attemptCount: 0
      }
    ])
  })

  it('user submits a conflicting revision, cycle, or unverified acceptanceCheck when updating SQLite, then transaction leaves stored DAG untouched', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const store = new SessionTaskGraphStore({ database, now: () => 1_000 })

    const created = store.update('sess-1', 'main', {
      expectedGraphRevision: 0,
      upsertNodes: [
        { nodeId: 'a', title: 'Step A', acceptanceCheck: 'pnpm test a' },
        { nodeId: 'b', title: 'Step B', dependsOn: ['a'] }
      ]
    })
    expect(created.ok).toBe(true)

    const casConflict = store.update('sess-1', 'main', {
      expectedGraphRevision: 0,
      upsertNodes: [{ nodeId: 'c', title: 'Conflict' }]
    })
    expect(casConflict.ok).toBe(false)
    expect(!casConflict.ok ? casConflict.code : null).toBe('revision_conflict')

    const cycle = store.update('sess-1', 'main', {
      expectedGraphRevision: 1,
      upsertNodes: [{ nodeId: 'a', title: 'Step A', dependsOn: ['b'] }]
    })
    expect(cycle.ok).toBe(false)
    expect(!cycle.ok ? cycle.code : null).toBe('cycle_detected')

    const noEvidence = store.update('sess-1', 'main', {
      expectedGraphRevision: 1,
      upsertNodes: [{ nodeId: 'a', title: 'Step A', status: 'verified' }]
    })
    expect(noEvidence.ok).toBe(false)
    expect(!noEvidence.ok ? noEvidence.code : null).toBe('missing_verification_evidence')

    const after = store.read('sess-1', 'main')
    expect(after.graphRevision).toBe(1)
    expect(after.nodes.map((node) => `${node.nodeId}:${node.status}`)).toEqual([
      'a:pending',
      'b:pending'
    ])
  })

  it('user revises a check when dependent work passed, then SQLite clears only affected evidence', async () => {
    const database = await createDatabase()
    insertSession(database, 'session')
    const store = new SessionTaskGraphStore({ database }).bind('session')
    const seed = store.update({
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'build',
          title: 'Build',
          status: 'verified',
          acceptanceCheck: 'compile',
          evidenceReceiptId: 'old'
        },
        {
          nodeId: 'test',
          title: 'Test',
          dependsOn: ['build'],
          status: 'verified',
          acceptanceCheck: 'unit',
          evidenceReceiptId: 'unit-1'
        },
        { nodeId: 'release', title: 'Release', dependsOn: ['test'] },
        {
          nodeId: 'docs',
          title: 'Write docs',
          status: 'verified',
          acceptanceCheck: 'spell',
          evidenceReceiptId: 'spell-1'
        }
      ]
    })
    expect(seed.ok && seed.readyNodeIds).toEqual(['release'])
    const changed = store.update({
      expectedGraphRevision: 1,
      upsertNodes: [
        { nodeId: 'build', title: 'Build', acceptanceCheck: 'compile --strict' },
        { nodeId: 'docs', title: 'Write docs', notes: 'Reviewed spelling' }
      ]
    })
    expect(changed.ok && changed.readyNodeIds).toEqual(['build'])
    const persisted = store.read()
    const nodes = new Map(persisted.nodes.map((node) => [node.nodeId, node]))
    expect(nodes.get('build')).toMatchObject({
      status: 'pending',
      acceptanceCheck: 'compile --strict'
    })
    expect(nodes.get('test')?.status).toBe('pending')
    expect(nodes.get('build')?.evidenceReceiptId).toBeUndefined()
    expect(nodes.get('test')?.evidenceReceiptId).toBeUndefined()
    expect(nodes.get('docs')).toMatchObject({ status: 'verified', evidenceReceiptId: 'spell-1' })
  })

  it('user replans a failed node in SQLite when upstream nodes are verified, then only failed subtree resets and verified upstream stays frozen', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const store = new SessionTaskGraphStore({ database, now: () => 1_000 })

    store.update('sess-1', 'main', {
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'n1',
          title: 'Upstream',
          status: 'verified',
          acceptanceCheck: 'check-1',
          evidenceReceiptId: 'rcpt-1',
          attemptCount: 1
        },
        { nodeId: 'n2', title: 'Failing', status: 'failed', dependsOn: ['n1'], attemptCount: 2 },
        { nodeId: 'n3', title: 'Downstream', status: 'blocked', dependsOn: ['n2'] }
      ]
    })

    const replanned = store.update('sess-1', 'main', {
      expectedGraphRevision: 1,
      replanFailedNodeId: 'n2',
      upsertNodes: []
    })
    expect(replanned.ok).toBe(true)
    if (!replanned.ok) return
    expect(replanned.replannedNodeIds).toEqual(['n2', 'n3'])
    expect(replanned.readyNodeIds).toEqual(['n2'])

    const persisted = store.read('sess-1', 'main')
    expect(persisted.graphRevision).toBe(2)
    expect(persisted.nodes.find((n) => n.nodeId === 'n1')?.status).toBe('verified')
    expect(persisted.nodes.find((n) => n.nodeId === 'n2')?.status).toBe('pending')
    expect(persisted.nodes.find((n) => n.nodeId === 'n2')?.attemptCount).toBe(2)
    expect(persisted.nodes.find((n) => n.nodeId === 'n3')?.status).toBe('pending')
  })

  it('user clones a session branch when diverging plans, then target branch gets an isolated copy and deleting session cascades all rows', async () => {
    const database = await createDatabase()
    insertSession(database, 'sess-1')
    const store = new SessionTaskGraphStore({ database, now: () => 1_000 })
    const mainBound = store.bind('sess-1', 'main')

    const seeded = mainBound.update({
      expectedGraphRevision: 0,
      upsertNodes: [
        { nodeId: 'root', title: 'Root task' },
        { nodeId: 'leaf', title: 'Leaf task', dependsOn: ['root'] }
      ]
    })
    expect(seeded.ok).toBe(true)

    const cloned = store.cloneBranch('sess-1', 'main', 'branch-exp')
    expect(cloned.graphRevision).toBe(1)
    expect(cloned.nodes.map((node) => node.nodeId)).toEqual(['root', 'leaf'])

    const branchUpdate = store.update('sess-1', 'branch-exp', {
      expectedGraphRevision: 1,
      upsertNodes: [{ nodeId: 'extra', title: 'Branch-only step', dependsOn: ['leaf'] }]
    })
    expect(branchUpdate.ok).toBe(true)

    expect(mainBound.read().graphRevision).toBe(1)
    expect(mainBound.read().nodes.map((node) => node.nodeId)).toEqual(['root', 'leaf'])
    expect(store.read('sess-1', 'branch-exp').graphRevision).toBe(2)
    expect(store.read('sess-1', 'branch-exp').nodes.map((node) => node.nodeId)).toEqual([
      'root',
      'leaf',
      'extra'
    ])

    database.connection.prepare('DELETE FROM sessions WHERE id = ?').run('sess-1')
    expect(
      database.connection.prepare('SELECT COUNT(*) FROM working_task_nodes').pluck().get()
    ).toBe(0)
    expect(
      database.connection.prepare('SELECT COUNT(*) FROM working_task_edges').pluck().get()
    ).toBe(0)
  })

  it('user clones and reopens a TaskGraph when nodes have roles, then orchestration fields survive intact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-task-graph-orch-'))
    temporaryDirs.push(dir)

    const firstDb = await createDatabase(dir)
    insertSession(firstDb, 'sess-orch')
    const store = new SessionTaskGraphStore({ database: firstDb, now: () => 5_000 })

    const updated = store.update('sess-orch', 'main', {
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'explore',
          title: 'Explore codebase',
          status: 'verified',
          role: 'explorer',
          assignedRunId: 'run_explorer_abc',
          isolationMode: 'shared-readonly',
          scopeFiles: ['src/index.ts'],
          acceptanceCheck: 'Identify entry points',
          evidenceReceiptId: 'subagent:run_explorer_abc',
          attemptCount: 1
        },
        {
          nodeId: 'implement',
          title: 'Implement DAG wiring',
          status: 'in_progress',
          dependsOn: ['explore'],
          role: 'coder',
          assignedRunId: 'run_coder_xyz',
          isolationMode: 'worktree',
          scopeFiles: ['src/dag.ts'],
          attemptCount: 1
        }
      ]
    })
    expect(updated.ok).toBe(true)

    const cloned = store.cloneBranch('sess-orch', 'main', 'branch-2')
    expect(cloned.nodes).toEqual([
      expect.objectContaining({
        nodeId: 'explore',
        role: 'explorer',
        assignedRunId: 'run_explorer_abc',
        isolationMode: 'shared-readonly'
      }),
      expect.objectContaining({
        nodeId: 'implement',
        role: 'coder',
        assignedRunId: 'run_coder_xyz',
        isolationMode: 'worktree'
      })
    ])

    firstDb.close()

    const reopenedDb = await createDatabase(dir)
    const reopenedStore = new SessionTaskGraphStore({ database: reopenedDb, now: () => 6_000 })
    expect(reopenedStore.read('sess-orch', 'main').nodes).toEqual(cloned.nodes)
    expect(reopenedStore.read('sess-orch', 'branch-2').nodes).toEqual(cloned.nodes)
  })
})
