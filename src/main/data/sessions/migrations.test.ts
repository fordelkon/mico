import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'

import { computeArtifactHandle } from './artifact-chunker'
import { ArtifactHandleStore } from './artifact-handle-store'
import { CasBlobStore } from './cas-blobs'
import { SessionDatabase } from './database'
import { type SessionMigrationId, sessionMigrations } from './migrations'

const databases: SessionDatabase[] = []
const paths: string[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) database.close()
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const EXPECTED_MIGRATIONS = [
  '0001_mvcc_session_store',
  '0002_tier2_tier3_harness',
  '0003_step_context_projections',
  '0004_projection_cas_blocks',
  '0005_artifact_run_links',
  '0005_auto_classification_permission',
  '0006_retained_intent_origins',
  '0007_governance_modes_and_grants',
  '0008_subagent_runs_and_events',
  '0009_code_mode_store_and_replay',
  '0010_turbo_approval',
  '0011_subagent_notices',
  '0012_subagent_parent_wait',
  '0013_subagent_workspace_and_task_nodes',
  '0014_subagent_assignments',
  '0015_subagent_run_identity'
] as const satisfies readonly SessionMigrationId[]

// The two 0005 migrations also shipped independently.
function createLegacySchema(
  db: Database.Database,
  through: SessionMigrationId,
  additional: readonly SessionMigrationId[] = []
): void {
  const end = sessionMigrations.findIndex(({ id }) => id === through)
  if (end === -1) throw new Error(`Missing migration ${through}`)
  db.pragma('foreign_keys = ON')
  db.exec(
    'CREATE TABLE session_schema_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)'
  )
  const mark = db.prepare('INSERT INTO session_schema_migrations VALUES (?, 1)')
  for (const [index, migration] of sessionMigrations.entries()) {
    if (index > end && !additional.includes(migration.id)) continue
    db.exec(migration.sql)
    migration.afterSql?.(db)
    mark.run(migration.id)
  }
}

const EXPECTED_SCHEMA_TABLES = [
  'approval_grants',
  'artifact_chunks',
  'artifact_chunks_fts',
  'artifact_handles',
  'artifact_run_links',
  'audit_journal',
  'authorization_decisions',
  'auxiliary_model_steps',
  'blobs',
  'code_mode_replay_logs',
  'code_mode_store',
  'compaction_notices',
  'context_checkpoints',
  'context_folds',
  'durable_approvals',
  'goal_attempts',
  'goals',
  'kind_registry',
  'model_step_projections',
  'model_steps',
  'mvcc_tx',
  'projection_blob_refs',
  'projection_snapshots',
  'retained_user_intents',
  'runs',
  'session_branches',
  'session_constraints',
  'session_follow_ups',
  'session_leases',
  'session_nodes',
  'session_schema_migrations',
  'session_taint',
  'sessions',
  'subagent_events',
  'subagent_notices',
  'subagent_runs',
  'subagent_steering',
  'tool_ledger',
  'tool_traces',
  'turn_steering',
  'turns',
  'working_task_edges',
  'working_task_nodes',
  'working_tasks'
] as const

describe('Session migrations', () => {
  it('user upgrades a 0012 database when shared workspace and task orchestration arrive, then legacy rows survive and constraints hold', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v13-upgrade-'))
    paths.push(directory)

    const preUpgrade = new Database(join(directory, 'sessions.db'))
    let initialHistoryDigest: string
    try {
      createLegacySchema(preUpgrade, '0012_subagent_parent_wait')
      preUpgrade.exec(`
        INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at)
          VALUES ('session-v12', 'Pre-0013', 1, 1, 1);
        INSERT INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
          VALUES ('turn-v12', 'session-v12', 'main', 1, 1, 1);
        INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at)
          VALUES ('run-v12', 'session-v12', 'main', 'turn-v12', 1, 'req-v12', 'completed', 1);
        INSERT INTO working_task_nodes (
          session_id, branch_id, node_id, graph_revision, title, status,
          scope_files_json, acceptance_check, evidence_receipt_id, attempt_count, notes,
          created_tx, updated_tx, created_at, updated_at
        ) VALUES
          ('session-v12', 'main', 'n1', 1, 'Inspect schema', 'verified', '["src/a.ts"]', 'pnpm test', 'rcpt-1', 1, 'Done', 1, 1, 10, 10),
          ('session-v12', 'main', 'n2', 1, 'Implement fix', 'pending', '["src/b.ts"]', 'pnpm test', NULL, 0, NULL, 1, 1, 10, 10);
        INSERT INTO working_task_edges (session_id, branch_id, node_id, depends_on_node_id)
          VALUES ('session-v12', 'main', 'n2', 'n1');
      `)
      const preBlobs = new CasBlobStore(preUpgrade)
      initialHistoryDigest = preBlobs.putText('{"messages":[{"role":"user","parts":[]}]}', {
        encoding: 'json',
        txId: 1,
        now: 10
      }).digest
      preUpgrade
        .prepare(
          `INSERT INTO subagent_runs (
             id, session_id, branch_id, parent_run_id, worker_id, role, task, state,
             context_mode, isolation_mode, max_steps, max_tool_calls, max_input_tokens,
             timeout_ms, history_blob_digest, created_tx, updated_tx, created_at, updated_at
           ) VALUES
             ('sr-ro', 'session-v12', 'main', 'run-v12', 'w-ro', 'explorer', 'Read', 'completed',
              'isolated', 'shared-readonly', 8, 24, 48000, 120000, NULL, 1, 1, 10, 10),
             ('sr-wt', 'session-v12', 'main', 'run-v12', 'w-wt', 'coder', 'Edit', 'completed',
              'isolated', 'worktree', 8, 24, 48000, 120000, ?, 1, 1, 10, 10)`
        )
        .run(initialHistoryDigest)
      preUpgrade.exec(`
        INSERT INTO subagent_events (id, subagent_run_id, session_id, seq, kind, state, created_at)
          VALUES ('se-v12', 'sr-wt', 'session-v12', 1, 'completed', 'completed', 11);
        INSERT INTO subagent_notices (settlement_key, subagent_run_id, policy_key, notice, created_tx)
          VALUES ('notice-v12', 'sr-wt', 'policy', 'Worker finished', 1);
      `)
    } finally {
      preUpgrade.close()
    }

    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()
    const db = upgraded.connection

    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    // Existing subagent rows, events, and notices survive intact.
    expect(
      db.prepare('SELECT id, isolation_mode, task_node_id FROM subagent_runs ORDER BY id').all()
    ).toEqual([
      { id: 'sr-ro', isolation_mode: 'shared-readonly', task_node_id: null },
      { id: 'sr-wt', isolation_mode: 'worktree', task_node_id: null }
    ])
    expect(db.prepare('SELECT id FROM subagent_events').pluck().all()).toEqual(['se-v12'])
    expect(db.prepare('SELECT notice FROM subagent_notices').pluck().all()).toEqual([
      'Worker finished'
    ])

    // subagent_runs now supports shared-workspace + task_node_id and rejects invalid isolation_mode.
    db.prepare(
      `INSERT INTO subagent_runs (
         id, session_id, branch_id, parent_run_id, role, task_node_id, task, state,
         context_mode, isolation_mode, max_steps, max_tool_calls, max_input_tokens,
         timeout_ms, created_tx, updated_tx, created_at, updated_at
       ) VALUES (
         'sr-ws', 'session-v12', 'main', 'run-v12', 'coder', 'n2', 'Patch file', 'running',
         'isolated', 'shared-workspace', 8, 24, 48000, 120000, 2, 2, 20, 20
       )`
    ).run()
    expect(
      db.prepare("SELECT isolation_mode, task_node_id FROM subagent_runs WHERE id = 'sr-ws'").get()
    ).toEqual({ isolation_mode: 'shared-workspace', task_node_id: 'n2' })
    expect(() =>
      db.exec("UPDATE subagent_runs SET isolation_mode = 'invalid' WHERE id = 'sr-ws'")
    ).toThrow(/CHECK/i)

    // Migrated working_task_nodes preserve legacy rows/edges and accept new orchestration columns.
    expect(
      db
        .prepare(
          `SELECT node_id, status, role, assigned_run_id, isolation_mode
           FROM working_task_nodes
           WHERE session_id = 'session-v12' AND branch_id = 'main'
           ORDER BY node_id`
        )
        .all()
    ).toEqual([
      {
        node_id: 'n1',
        status: 'verified',
        role: null,
        assigned_run_id: null,
        isolation_mode: null
      },
      {
        node_id: 'n2',
        status: 'pending',
        role: null,
        assigned_run_id: null,
        isolation_mode: null
      }
    ])
    expect(
      db
        .prepare(
          `SELECT node_id, depends_on_node_id
           FROM working_task_edges
           WHERE session_id = 'session-v12' AND branch_id = 'main'`
        )
        .all()
    ).toEqual([{ node_id: 'n2', depends_on_node_id: 'n1' }])

    db.prepare(
      `UPDATE working_task_nodes
       SET status = 'in_progress', role = 'coder', assigned_run_id = 'sr-ws', isolation_mode = 'shared-workspace'
       WHERE session_id = 'session-v12' AND branch_id = 'main' AND node_id = 'n2'`
    ).run()
    expect(
      db
        .prepare(
          `SELECT role, assigned_run_id, isolation_mode
           FROM working_task_nodes
           WHERE session_id = 'session-v12' AND branch_id = 'main' AND node_id = 'n2'`
        )
        .get()
    ).toEqual({
      role: 'coder',
      assigned_run_id: 'sr-ws',
      isolation_mode: 'shared-workspace'
    })

    // working_task_nodes enforces the isolation_mode CHECK constraint.
    expect(() =>
      db.exec(
        "UPDATE working_task_nodes SET isolation_mode = 'invalid' WHERE session_id = 'session-v12' AND node_id = 'n2'"
      )
    ).toThrow(/CHECK/i)

    // subagent_runs CAS blob triggers remain intact on UPDATE and CASCADE DELETE.
    const blobs = new CasBlobStore(db)
    const nextHistory = blobs.putText('{"messages":[{"role":"assistant","parts":[]}]}', {
      encoding: 'json',
      txId: 3,
      now: 35
    })
    db.prepare("UPDATE subagent_runs SET history_blob_digest = ? WHERE id = 'sr-wt'").run(
      nextHistory.digest
    )
    expect(blobs.stat(initialHistoryDigest)?.refCount).toBe(0)
    expect(blobs.stat(nextHistory.digest)?.refCount).toBe(1)

    db.prepare("DELETE FROM sessions WHERE id = 'session-v12'").run()
    expect(blobs.stat(nextHistory.digest)?.refCount).toBe(0)
    expect(blobs.pruneUnreferenced()).toBe(2)
    expect(db.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each([
    ['1c20d23a', false],
    ['17128b36', true]
  ] as const)(
    'user upgrades an intermediate 0012 database from %s when 0013 applies, then existing rows survive without duplicate column errors',
    async (_commit, hasTaskColumns) => {
      const directory = await mkdtemp(join(tmpdir(), 'mico-v13-intermediate-'))
      paths.push(directory)

      const intermediate = new Database(join(directory, 'sessions.db'))
      try {
        createLegacySchema(intermediate, '0012_subagent_parent_wait')
        // Simulate a database initialized on commit 1c20d23a or 17128b36..ef66c71f before 0013 existed.
        intermediate.exec(`
          ALTER TABLE subagent_runs RENAME COLUMN isolation_mode TO previous_isolation_mode;
          ALTER TABLE subagent_runs ADD COLUMN isolation_mode TEXT NOT NULL DEFAULT 'shared-readonly'
            CHECK(isolation_mode IN ('shared-readonly', 'shared-workspace', 'worktree'));
          ALTER TABLE subagent_runs DROP COLUMN previous_isolation_mode;
          INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at)
            VALUES ('session-mid', 'Intermediate', 1, 1, 1);
        `)
        if (hasTaskColumns) {
          intermediate.exec(`
            ALTER TABLE subagent_runs ADD COLUMN task_node_id TEXT;
            ALTER TABLE working_task_nodes ADD COLUMN role TEXT;
            ALTER TABLE working_task_nodes ADD COLUMN assigned_run_id TEXT;
            ALTER TABLE working_task_nodes ADD COLUMN isolation_mode TEXT
              CHECK(isolation_mode IS NULL OR isolation_mode IN ('shared-readonly', 'shared-workspace', 'worktree'));

            INSERT INTO working_task_nodes (
              session_id, branch_id, node_id, graph_revision, title, status,
              scope_files_json, role, assigned_run_id, isolation_mode,
              created_tx, updated_tx, created_at, updated_at
            ) VALUES (
              'session-mid', 'main', 'node-mid', 1, 'Already wired', 'in_progress',
              '["src/x.ts"]', 'coder', 'sr-mid', 'shared-workspace',
              1, 1, 10, 10
            );
            INSERT INTO subagent_runs (
              id, session_id, branch_id, worker_id, role, task_node_id, task, state,
              context_mode, isolation_mode, max_steps, max_tool_calls, max_input_tokens,
              timeout_ms, created_tx, updated_tx, created_at, updated_at
            ) VALUES (
              'sr-mid', 'session-mid', 'main', 'w-mid', 'coder', 'node-mid', 'Edit', 'running',
              'isolated', 'shared-workspace', 8, 24, 48000, 120000, 1, 1, 10, 10
            );
          `)
        } else {
          intermediate.exec(`
            INSERT INTO working_task_nodes (
              session_id, branch_id, node_id, graph_revision, title, status,
              scope_files_json, created_tx, updated_tx, created_at, updated_at
            ) VALUES (
              'session-mid', 'main', 'node-mid', 1, 'Pre task columns', 'pending',
              '["src/x.ts"]', 1, 1, 10, 10
            );
            INSERT INTO subagent_runs (
              id, session_id, branch_id, worker_id, role, task, state,
              context_mode, isolation_mode, max_steps, max_tool_calls, max_input_tokens,
              timeout_ms, created_tx, updated_tx, created_at, updated_at
            ) VALUES (
              'sr-mid', 'session-mid', 'main', 'w-mid', 'coder', 'Edit', 'running',
              'isolated', 'shared-workspace', 8, 24, 48000, 120000, 1, 1, 10, 10
            );
          `)
        }
        intermediate.exec(`
          INSERT INTO subagent_events (id, subagent_run_id, session_id, seq, kind, state, created_at)
            VALUES ('se-mid', 'sr-mid', 'session-mid', 1, 'spawned', 'running', 10);
          INSERT INTO subagent_notices (settlement_key, subagent_run_id, policy_key, notice, created_tx)
            VALUES ('notice-mid', 'sr-mid', 'policy', 'In flight', 1);
        `)
      } finally {
        intermediate.close()
      }

      const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
      databases.push(upgraded)
      await upgraded.initialize()
      const db = upgraded.connection

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(
        db
          .prepare("SELECT isolation_mode, task_node_id FROM subagent_runs WHERE id = 'sr-mid'")
          .get()
      ).toEqual({
        isolation_mode: 'shared-workspace',
        task_node_id: hasTaskColumns ? 'node-mid' : null
      })

      expect(
        db
          .prepare(
            `SELECT node_id, title, status, scope_files_json, role, assigned_run_id, isolation_mode, attempt_count
             FROM working_task_nodes
             WHERE session_id = 'session-mid' AND branch_id = 'main'`
          )
          .all()
      ).toEqual([
        hasTaskColumns
          ? {
              node_id: 'node-mid',
              title: 'Already wired',
              status: 'in_progress',
              scope_files_json: '["src/x.ts"]',
              role: 'coder',
              assigned_run_id: 'sr-mid',
              isolation_mode: 'shared-workspace',
              attempt_count: 0
            }
          : {
              node_id: 'node-mid',
              title: 'Pre task columns',
              status: 'pending',
              scope_files_json: '["src/x.ts"]',
              role: null,
              assigned_run_id: null,
              isolation_mode: null,
              attempt_count: 0
            }
      ])
      expect(db.prepare('SELECT id FROM subagent_events').pluck().all()).toEqual(['se-mid'])
      expect(db.prepare('SELECT notice FROM subagent_notices').pluck().all()).toEqual(['In flight'])
      expect(() =>
        db.exec("UPDATE subagent_runs SET isolation_mode = 'invalid' WHERE id = 'sr-mid'")
      ).toThrow(/CHECK/i)
      expect(() =>
        db.exec(
          "UPDATE working_task_nodes SET isolation_mode = 'invalid' WHERE node_id = 'node-mid'"
        )
      ).toThrow(/CHECK/i)

      // Reopening after upgrade is idempotent and preserves the recorded 0013 ledger entry.
      const recorded = db
        .prepare<[], { id: string; applied_at: number }>(
          'SELECT id, applied_at FROM session_schema_migrations ORDER BY id'
        )
        .all()
      expect(recorded.map(({ id }) => id)).toEqual(EXPECTED_MIGRATIONS)
      upgraded.close()
      await upgraded.initialize()
      expect(
        upgraded.connection
          .prepare('SELECT id, applied_at FROM session_schema_migrations ORDER BY id')
          .all()
      ).toEqual(recorded)
    }
  )

  it('user upgrades when a worker has events and a notice, then both survive the new wait state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-worker-wait-'))
    paths.push(directory)
    const legacy = new Database(join(directory, 'sessions.db'))
    try {
      createLegacySchema(legacy, '0011_subagent_notices')
      legacy.exec(`
        INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at)
          VALUES ('s', 'Existing session', 1, 1, 1);
        INSERT INTO subagent_runs (
          id, session_id, worker_id, role, task, state, context_mode,
          max_steps, max_tool_calls, max_input_tokens, timeout_ms, created_tx, updated_tx, updated_at
        ) VALUES ('w', 's', 'worker', 'explorer', 'Inspect', 'completed', 'isolated',
          8, 24, 48000, 120000, 1, 1, 10);
        INSERT INTO subagent_events (id, subagent_run_id, session_id, seq, kind, state, created_at)
          VALUES ('e1', 'w', 's', 1, 'progress', NULL, 9),
                 ('e2', 'w', 's', 2, 'completed', 'completed', 10);
        INSERT INTO subagent_notices (settlement_key, subagent_run_id, policy_key, notice, created_tx)
          VALUES ('done', 'w', 'policy', 'Found it', 1);
      `)
    } finally {
      legacy.close()
    }

    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()
    const db = upgraded.connection
    expect(db.prepare('SELECT state FROM subagent_runs').pluck().get()).toBe('completed')
    expect(db.prepare('SELECT state FROM subagent_events ORDER BY seq').pluck().all()).toEqual([
      null,
      'completed'
    ])
    expect(db.prepare('SELECT notice FROM subagent_notices').pluck().get()).toBe('Found it')
    for (const table of ['subagent_runs', 'subagent_events']) {
      db.exec(`UPDATE ${table} SET state = 'waiting_parent'`)
      expect(() => db.exec(`UPDATE ${table} SET state = 'unknown'`)).toThrow(/CHECK/i)
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('user upgrades when workers have pending instructions, then only active assignments keep them', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-worker-assignments-'))
    paths.push(directory)
    const legacy = new Database(join(directory, 'sessions.db'))
    try {
      createLegacySchema(legacy, '0013_subagent_workspace_and_task_nodes')
      legacy.exec(`
        INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at)
          VALUES ('s', 'Existing session', 1, 1, 1);
        INSERT INTO subagent_runs (
          id, session_id, worker_id, role, task, state, context_mode,
          max_steps, max_tool_calls, max_input_tokens, timeout_ms, created_tx, updated_tx, updated_at
        ) VALUES ('a', 's', 'w1', 'explorer', 'Inspect', 'waiting_parent', 'isolated', 8, 24, 48000, 120000, 1, 1, 10),
                 ('b', 's', 'w2', 'coder', 'Patch', 'waiting_merge', 'isolated', 8, 24, 48000, 120000, 1, 1, 10);
        INSERT INTO subagent_steering (id, subagent_run_id, session_id, text, status, created_tx, created_at)
          VALUES ('m1', 'a', 's', 'Continue', 'pending', 1, 10),
                 ('m2', 'b', 's', 'Review', 'pending', 1, 10),
                 ('m3', 'b', 's', 'Check', 'applied', 1, 10);
        INSERT INTO subagent_events (id, subagent_run_id, session_id, seq, kind, state, created_at)
          VALUES ('e', 'a', 's', 1, 'message_sent', 'waiting_parent', 10);
      `)
    } finally {
      legacy.close()
    }
    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()
    const db = upgraded.connection
    expect(db.prepare('SELECT state, assignment_id FROM subagent_runs ORDER BY id').all()).toEqual([
      { state: 'waiting_parent', assignment_id: null },
      { state: 'waiting_merge', assignment_id: null }
    ])
    expect(db.prepare('SELECT status FROM subagent_steering ORDER BY id').pluck().all()).toEqual([
      'pending',
      'expired',
      'applied'
    ])
    expect(db.prepare('SELECT state FROM subagent_events').pluck().get()).toBe('waiting_parent')
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('user upgrades when Turbo becomes available, then previous decisions and worker limits are preserved', () => {
    const db = new Database(':memory:')
    try {
      createLegacySchema(db, '0009_code_mode_store_and_replay')
      db.exec(`
        INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at, approval_mode)
          VALUES ('s', 'Existing session', 1, 1, 1, 'auto'), ('retired', 'Retired mode', 1, 1, 1, 'accept-edits');
        INSERT INTO authorization_decisions (
          id, tx_id, session_id, tool_call_id, tool_name, args_sha256,
          decision, reason, actor, entry_hash, created_at, approval_mode
        ) VALUES ('d', 1, 's', 'call', 'Read', hex(zeroblob(32)),
          'auto_approved', 'Read', 'policy', hex(zeroblob(32)), 1, 'accept-edits');
        INSERT INTO subagent_runs (
          id, session_id, branch_id, worker_id, role, task, state, context_mode,
          max_steps, max_tool_calls, max_input_tokens, timeout_ms, worktree_state,
          created_tx, updated_tx, created_at, updated_at, approval_mode
        ) VALUES ('w', 's', 'main', 'worker', 'explorer', 'Inspect', 'completed', 'isolated',
          8, 24, 48000, 120000, 'none', 1, 1, 10, 10, 'dont-ask');
      `)
      const upgrade = sessionMigrations.find((migration) => migration.id === '0010_turbo_approval')
      if (!upgrade) throw new Error('Missing Turbo migration')
      db.exec(upgrade.sql)
      expect(
        db.prepare("SELECT approval_mode FROM sessions WHERE id = 'retired'").pluck().get()
      ).toBe('ask')
      db.exec("DELETE FROM sessions WHERE id = 'retired'")
      for (const [table, mode] of [
        ['sessions', 'auto'],
        ['authorization_decisions', 'accept-edits'],
        ['subagent_runs', 'dont-ask']
      ]) {
        expect(db.prepare(`SELECT approval_mode FROM ${table}`).pluck().get()).toBe(mode)
        expect(db.prepare(`UPDATE ${table} SET approval_mode = 'turbo'`).run().changes).toBe(1)
        expect(() => db.exec(`UPDATE ${table} SET approval_mode = 'invalid'`)).toThrow(/CHECK/i)
      }
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
  })

  it('user initializes a fresh session database when opening v1, then only normalized MVCC and CAS tables exist without json_extract indexes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v1-schema-'))
    paths.push(directory)
    const database = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(database)
    await database.initialize()

    expect(sessionMigrations.map(({ id }) => id)).toEqual(EXPECTED_MIGRATIONS)
    expect(
      database.connection
        .prepare('SELECT id FROM session_schema_migrations ORDER BY id')
        .pluck()
        .all()
    ).toEqual(EXPECTED_MIGRATIONS)

    const tables = database.connection
      .prepare<[], { name: string }>(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%'
           AND name NOT LIKE 'artifact_chunks_fts_%'
         ORDER BY name ASC`
      )
      .all()
      .map((row) => row.name)
    expect(tables).toEqual([...EXPECTED_SCHEMA_TABLES])

    const expressionIndexes = database.connection
      .prepare<[], { name: string; sql: string | null }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql LIKE '%json_extract%'"
      )
      .all()
    expect(expressionIndexes).toEqual([])

    const domains = database.connection
      .prepare<[], { domain: string; count: number }>(
        'SELECT domain, COUNT(*) AS count FROM kind_registry GROUP BY domain ORDER BY domain ASC'
      )
      .all()
    expect(domains).toEqual([
      { domain: 'artifact', count: 5 },
      { domain: 'audit', count: 29 },
      { domain: 'node', count: 26 },
      { domain: 'projection', count: 3 }
    ])

    const indexNames = database.connection
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'"
      )
      .all()
      .map((row) => row.name)
    expect(indexNames).toEqual(
      expect.arrayContaining([
        'runs_one_running_per_session',
        'tool_ledger_turn_unknown',
        'tool_ledger_task_progress',
        'context_checkpoints_session_seq',
        'turn_steering_session_applied',
        'session_nodes_session_seq',
        'session_constraints_active',
        'context_folds_active',
        'authorization_decisions_session_tx',
        'auxiliary_model_steps_session',
        'working_task_nodes_session_status',
        'durable_approvals_session_status',
        'goals_session_status',
        'model_step_projections_session',
        'model_step_projections_session_run',
        'projection_blob_refs_digest',
        'retained_user_intents_session_seq',
        'approval_grants_active_unique',
        'approval_grants_lookup',
        'approval_grants_expires',
        'subagent_runs_session_branch',
        'subagent_runs_parent_run',
        'subagent_runs_parent_subagent',
        'subagent_runs_active',
        'subagent_events_run_seq',
        'subagent_events_session_created',
        'subagent_steering_run_status',
        'code_mode_store_session_branch',
        'code_mode_replay_logs_session_branch',
        'code_mode_replay_logs_run'
      ])
    )

    const authColumns = database.connection
      .prepare<[], { name: string }>('PRAGMA table_info(authorization_decisions)')
      .all()
      .map((row) => row.name)
    expect(authColumns).toEqual(
      expect.arrayContaining(['decision_source', 'rationale', 'approval_mode', 'grant_id'])
    )

    const sessionColumns = database.connection
      .prepare<[], { name: string }>('PRAGMA table_info(sessions)')
      .all()
      .map((row) => row.name)
    expect(sessionColumns).toEqual(expect.arrayContaining(['sandbox_mode', 'approval_mode']))

    const taintColumns = database.connection
      .prepare<[], { name: string }>('PRAGMA table_info(session_taint)')
      .all()
      .map((row) => row.name)
    expect(taintColumns).toEqual(
      expect.arrayContaining(['sensitivity_tier', 'tainted_turn_id', 'declassified_at_tx'])
    )

    const projectionColumns = database.connection
      .prepare<[], { name: string }>('PRAGMA table_info(model_step_projections)')
      .all()
      .map((row) => row.name)
    expect(projectionColumns).toEqual(
      expect.arrayContaining([
        'thinking_effort',
        'task_phase',
        'wire_protocol',
        'calibration_factor',
        'idle_ttl_expired',
        'tools_digest_changed',
        'budget_exceeded'
      ])
    )

    const taskNodeColumns = database.connection
      .prepare<[], { name: string }>('PRAGMA table_info(working_task_nodes)')
      .all()
      .map((row) => row.name)
    expect(taskNodeColumns).toEqual(
      expect.arrayContaining(['role', 'assigned_run_id', 'isolation_mode'])
    )

    const subagentRunColumns = database.connection
      .prepare<[], { name: string }>('PRAGMA table_info(subagent_runs)')
      .all()
      .map((row) => row.name)
    expect(subagentRunColumns).toEqual(expect.arrayContaining(['task_node_id']))
  })

  it.each(['0001_runtime_log', '0005_future_change'])(
    'user opens a database when migration %s is unknown, then startup refuses it',
    async (unknownId) => {
      const directory = await mkdtemp(join(tmpdir(), 'mico-v1-legacy-guard-'))
      paths.push(directory)
      const legacy = new Database(join(directory, 'sessions.db'))
      try {
        legacy.exec(
          'CREATE TABLE session_schema_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)'
        )
        legacy
          .prepare('INSERT INTO session_schema_migrations (id, applied_at) VALUES (?, ?)')
          .run(unknownId, 1)
      } finally {
        legacy.close()
      }

      const reopened = new SessionDatabase({ getUserDataPath: () => directory })
      databases.push(reopened)
      await expect(reopened.initialize()).rejects.toThrow(`unknown migration ${unknownId}`)
    }
  )

  it.each([
    ['artifact links', ['0005_artifact_run_links']],
    ['classifier', ['0005_auto_classification_permission']],
    ['both', ['0005_artifact_run_links', '0005_auto_classification_permission']]
  ] as const)(
    'user upgrades when %s migrations already exist, then data survives and reopening is idempotent',
    async (_label, ids) => {
      const directory = await mkdtemp(join(tmpdir(), 'mico-parallel-upgrade-'))
      paths.push(directory)
      const existing = new Set<string>(ids)
      const old = new Database(join(directory, 'sessions.db'))
      try {
        createLegacySchema(old, '0004_projection_cas_blocks', ids)
        old.exec(
          "INSERT INTO sessions(id, title, created_at, updated_at, last_activity_at) VALUES ('s', 'Conversation', 1, 1, 1)"
        )
        if (existing.has('0005_artifact_run_links')) {
          new ArtifactHandleStore(old).putText('s', 'preserved evidence', { toolName: 'Read' })
        }
        if (existing.has('0005_auto_classification_permission')) {
          old
            .prepare(`INSERT INTO retained_user_intents(id, session_id, seq, kind, content, content_hash, created_at)
          VALUES ('i', 's', 1, 'user_message', 'Original intent', ?, 2)`)
            .run('a'.repeat(64))
        }
      } finally {
        old.close()
      }

      const database = new SessionDatabase({ getUserDataPath: () => directory })
      databases.push(database)
      await database.initialize()
      const db = database.connection
      const migrations = 'SELECT id, applied_at FROM session_schema_migrations ORDER BY id'
      const history = db.prepare<[], { id: string; applied_at: number }>(migrations).all()
      expect(
        history.filter(({ id, applied_at }) => existing.has(id) && applied_at === 1)
      ).toHaveLength(existing.size)
      expect(history.map(({ id }) => id)).toEqual(EXPECTED_MIGRATIONS)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      const handle = computeArtifactHandle('preserved evidence')
      const artifact = new ArtifactHandleStore(db)
      expect(artifact.has('s', handle)).toBe(existing.has('0005_artifact_run_links'))
      expect(
        db
          .prepare('SELECT id, content, content_hash, run_id, branch_id FROM retained_user_intents')
          .all()
      ).toEqual(
        existing.has('0005_auto_classification_permission')
          ? [
              {
                id: 'i',
                content: 'Original intent',
                content_hash: 'a'.repeat(64),
                run_id: null,
                branch_id: 'main'
              }
            ]
          : []
      )

      artifact.putText('s', 'new evidence')
      db.prepare(`INSERT INTO retained_user_intents(id, session_id, seq, kind, content, content_hash, created_at, branch_id)
       VALUES ('new', 's', 2, 'explicit_restriction', 'Check before editing', ?, 3, 'experiment')`).run(
        'b'.repeat(64)
      )
      database.close()
      await database.initialize()
      expect(database.connection.prepare(migrations).all()).toEqual(history)
      expect(
        new ArtifactHandleStore(database.connection).get('s', computeArtifactHandle('new evidence'))
      ).toBe('new evidence')
      expect(
        database.connection
          .prepare("SELECT branch_id, run_id FROM retained_user_intents WHERE id = 'new'")
          .get()
      ).toEqual({ branch_id: 'experiment', run_id: null })
    }
  )

  it('user reopens a v1 database when artifacts and constraints exist, then constraints hold and deleting a session prunes CAS blobs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v1-reopen-'))
    paths.push(directory)
    const first = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(first)
    await first.initialize()

    const db = first.connection
    db.prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
    ).run('session-1', 'Clean V1')
    db.prepare(
      `INSERT INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
       VALUES ('turn-1', 'session-1', 'main', 1, 1, 1)`
    ).run()
    db.prepare(
      `INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at)
       VALUES ('run-1', 'session-1', 'main', 'turn-1', 1, 'req-1', 'completed', 1)`
    ).run()

    // Duplicate checkpoint coverage boundary on the same branch is rejected by UNIQUE constraint.
    const blobs = new CasBlobStore(db)
    const summaryBlob = blobs.putText('Summary.', { encoding: 'utf-8', txId: 1, now: 2 })
    const insertCheckpoint = db.prepare(
      `INSERT INTO context_checkpoints (
         id, session_id, branch_id, run_id, session_sequence, through_sequence,
         source_digest, trigger, summary_blob_digest, payload_digest, created_tx, created_at
       ) VALUES (?, 'session-1', 'main', 'run-1', ?, ?, ?, 'manual', ?, ?, 1, 2)`
    )
    insertCheckpoint.run('ckpt-1', 2, 1, 'a'.repeat(64), summaryBlob.digest, 'b'.repeat(64))
    expect(() =>
      insertCheckpoint.run('ckpt-2', 3, 1, 'a'.repeat(64), summaryBlob.digest, 'b'.repeat(64))
    ).toThrow(/UNIQUE/i)

    // Store a large artifact indexed by FTS5 and verify restart durability.
    const largeOutput = `${'clean-v1-searchable-token alpha beta\n'.repeat(160)}`
    const expectedHandle = computeArtifactHandle(largeOutput)
    new ArtifactHandleStore(db, blobs).put('session-1', expectedHandle, largeOutput, {
      runId: 'run-1',
      toolCallId: 'call-1',
      toolName: 'Read',
      now: 3
    })
    first.close()

    const reopened = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(reopened)
    await reopened.initialize()

    const reopenedArtifacts = new ArtifactHandleStore(reopened.connection)
    expect(reopenedArtifacts.get('session-1', expectedHandle)).toBe(largeOutput)
    expect(reopenedArtifacts.search('session-1', 'clean-v1-searchable-token')[0]?.handle).toBe(
      expectedHandle
    )

    // Deleting the session cascades every child row and decrements all CAS blob ref counts to zero.
    reopened.connection.prepare('DELETE FROM sessions WHERE id = ?').run('session-1')
    expect(new CasBlobStore(reopened.connection).pruneUnreferenced()).toBe(2)
    expect(reopened.connection.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
  })

  it('user upgrades from 0004 when handles have multiple origins, then ledger links survive and unowned artifacts stay on main', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v5-upgrade-'))
    paths.push(directory)
    const old = new Database(join(directory, 'sessions.db'))
    try {
      createLegacySchema(old, '0004_projection_cas_blocks')
      old.exec(`
        INSERT INTO sessions(id, title, created_at, updated_at, last_activity_at) VALUES ('s', 'Older session', 1, 1, 1);
        INSERT INTO turns(id, session_id, branch_id, ordinal, created_tx, created_at) VALUES
          ('t1', 's', 'main', 1, 1, 1), ('t2', 's', 'child', 2, 2, 2);
        INSERT INTO runs(id, session_id, branch_id, turn_id, attempt, request_id, status, started_at, started_seq) VALUES
          ('r1','s','main','t1',1,'q1','completed',1,1), ('r2','s','child','t2',1,'q2','completed',2,2);
        INSERT INTO tool_ledger(run_id, step_index, tool_call_id, session_id, turn_id, tool_name, state, result_handle, created_tx, updated_tx)
          VALUES ('r2',1,'call','s','t2','Read','settled','shared',2,2);
      `)
      const blobs = new CasBlobStore(old)
      for (const handle of ['shared', 'orphan', 'private']) {
        const { digest } = blobs.putText(handle)
        old
          .prepare(`INSERT INTO artifact_handles(
          session_id, handle, run_id, blob_digest, l0_preview, byte_length, utf16_length, created_tx, created_at
        ) VALUES ('s', ?, ?, ?, '', 1, 1, 1, 1)`)
          .run(handle, handle === 'orphan' ? null : 'r1', digest)
      }
    } finally {
      old.close()
    }
    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()
    const handles = new ArtifactHandleStore(upgraded.connection)
    expect(handles.get('s', 'shared')).toBe('shared')
    expect(handles.get('s', 'orphan')).toBe('orphan')
    expect(handles.get('s', 'private')).toBe('private')
    upgraded.connection.exec("UPDATE sessions SET active_branch_id = 'child' WHERE id = 's'")
    expect(handles.get('s', 'shared')).toBe('shared')
    expect(handles.get('s', 'private')).toBeUndefined()
    expect(handles.get('s', 'orphan')).toBeUndefined()
  })

  it('user upgrades a 0003 database when 0004 applies, then projection columns default and blob ref triggers stay exact on update and cascade', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v4-upgrade-'))
    paths.push(directory)

    // Build a genuine pre-0004 database containing an existing model_step_projections row.
    const preUpgrade = new Database(join(directory, 'sessions.db'))
    try {
      createLegacySchema(preUpgrade, '0003_step_context_projections')
      preUpgrade
        .prepare(
          'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
        )
        .run('session-1', 'Pre-0004')
      preUpgrade
        .prepare(
          `INSERT INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
           VALUES ('turn-1', 'session-1', 'main', 1, 1, 1)`
        )
        .run()
      preUpgrade
        .prepare(
          `INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at)
           VALUES ('run-1', 'session-1', 'main', 'turn-1', 1, 'req-1', 'completed', 1)`
        )
        .run()
      const preBlobs = new CasBlobStore(preUpgrade)
      const manifestBlob = preBlobs.putText('{"schemaVersion":1}', {
        encoding: 'json',
        txId: 1,
        now: 1
      })
      preUpgrade
        .prepare(
          `INSERT INTO model_step_projections (
             run_id, step_index, session_id, turn_id, projection_blob_digest,
             model_id, provider_id, estimated_input_tokens, created_tx, created_at
           ) VALUES ('run-1', 1, 'session-1', 'turn-1', ?, 'claude', 'anthropic', 100, 1, 1)`
        )
        .run(manifestBlob.digest)
    } finally {
      preUpgrade.close()
    }

    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()

    const db = upgraded.connection
    const migratedRow = db
      .prepare<
        [],
        {
          thinking_effort: string | null
          task_phase: string | null
          wire_protocol: string | null
          calibration_factor: number | null
          idle_ttl_expired: number
          tools_digest_changed: number
          budget_exceeded: number
        }
      >(
        `SELECT thinking_effort, task_phase, wire_protocol, calibration_factor,
                idle_ttl_expired, tools_digest_changed, budget_exceeded
         FROM model_step_projections WHERE run_id = 'run-1' AND step_index = 1`
      )
      .get()
    expect(migratedRow).toEqual({
      thinking_effort: null,
      task_phase: null,
      wire_protocol: null,
      calibration_factor: null,
      idle_ttl_expired: 0,
      tools_digest_changed: 0,
      budget_exceeded: 0
    })

    // Exercise projection_blob_refs INSERT -> UPDATE (fires _au) -> CASCADE DELETE (fires _ad).
    const blobs = new CasBlobStore(db)
    const blobA = blobs.putText('part-text-a', { encoding: 'utf-8', txId: 2, now: 2 })
    const blobB = blobs.putText('part-text-b', { encoding: 'utf-8', txId: 2, now: 2 })
    db.prepare(
      `INSERT INTO projection_blob_refs (run_id, step_index, blob_digest) VALUES ('run-1', 1, ?)`
    ).run(blobA.digest)
    db.prepare(
      `UPDATE projection_blob_refs SET blob_digest = ? WHERE run_id = 'run-1' AND step_index = 1`
    ).run(blobB.digest)
    expect(blobs.stat(blobA.digest)?.refCount).toBe(0)
    expect(blobs.stat(blobB.digest)?.refCount).toBe(1)

    db.prepare('DELETE FROM sessions WHERE id = ?').run('session-1')
    expect(db.prepare('SELECT COUNT(*) FROM projection_blob_refs').pluck().get()).toBe(0)
    expect(blobs.stat(blobB.digest)?.refCount).toBe(0)
    expect(blobs.pruneUnreferenced()).toBe(3)
    expect(db.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
  })

  it('user upgrades a 0004 database when 0005 applies, then retained intents and classifier columns work without losing existing rows', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v5-upgrade-'))
    paths.push(directory)

    const preUpgrade = new Database(join(directory, 'sessions.db'))
    try {
      createLegacySchema(preUpgrade, '0004_projection_cas_blocks')
      preUpgrade
        .prepare(
          'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
        )
        .run('session-v4', 'Pre-0005')
      preUpgrade
        .prepare(
          `INSERT INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
           VALUES ('turn-v4', 'session-v4', 'main', 1, 1, 1)`
        )
        .run()
      preUpgrade
        .prepare(
          `INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at)
           VALUES ('run-v4', 'session-v4', 'main', 'turn-v4', 1, 'req-v4', 'completed', 1)`
        )
        .run()
      preUpgrade
        .prepare(
          `INSERT INTO authorization_decisions (
             id, tx_id, session_id, run_id, tool_call_id, tool_name, args_sha256,
             decision, reason, actor, entry_hash, created_at
           ) VALUES ('dec-v4', 1, 'session-v4', 'run-v4', 'call-1', 'Read', ?, 'auto_approved', 'Legacy policy', 'policy', ?, 10)`
        )
        .run('a'.repeat(64), 'b'.repeat(64))
      preUpgrade
        .prepare(
          `INSERT INTO auxiliary_model_steps (
             id, session_id, run_id, source_kind, trace_id, span_id,
             role, total_tokens, duration_ms, created_tx, created_at
           ) VALUES ('aux-v4', 'session-v4', 'run-v4', 'subagent_step', 'trace-1', 'span-1', 'explorer', 250, 80, 1, 20)`
        )
        .run()
    } finally {
      preUpgrade.close()
    }

    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()

    const db = upgraded.connection
    const legacyDecision = db
      .prepare<[], { id: string; decision_source: string | null; rationale: string | null }>(
        "SELECT id, decision_source, rationale FROM authorization_decisions WHERE id = 'dec-v4'"
      )
      .get()
    expect(legacyDecision).toEqual({
      id: 'dec-v4',
      decision_source: null,
      rationale: null
    })

    // Invalid decision_source values fail the CHECK constraint.
    expect(() =>
      db
        .prepare(
          `INSERT INTO authorization_decisions (
             id, tx_id, session_id, run_id, tool_call_id, tool_name, args_sha256,
             decision, reason, actor, decision_source, entry_hash, created_at
           ) VALUES ('dec-bad', 2, 'session-v4', 'run-v4', 'call-2', 'Bash', ?, 'auto_approved', 'bad', 'policy', 'bogus', ?, 11)`
        )
        .run('c'.repeat(64), 'd'.repeat(64))
    ).toThrow(/CHECK/i)

    // Pre-existing auxiliary step survives and new classifier_step inserts cleanly.
    const existingAux = db
      .prepare<[], { id: string; source_kind: string; total_tokens: number }>(
        "SELECT id, source_kind, total_tokens FROM auxiliary_model_steps WHERE id = 'aux-v4'"
      )
      .get()
    expect(existingAux).toEqual({
      id: 'aux-v4',
      source_kind: 'subagent_step',
      total_tokens: 250
    })

    db.prepare(
      `INSERT INTO auxiliary_model_steps (
         id, session_id, run_id, source_kind, trace_id, span_id,
         role, total_tokens, duration_ms, created_tx, created_at
       ) VALUES ('aux-cls', 'session-v4', 'run-v4', 'classifier_step', 'trace-1', 'span-2', 'classifier', 90, 35, 2, 30)`
    ).run()
    expect(
      db.prepare("SELECT source_kind FROM auxiliary_model_steps WHERE id = 'aux-cls'").pluck().get()
    ).toBe('classifier_step')

    // retained_user_intents enforces UNIQUE(session_id, seq) and cascades on session delete.
    db.prepare(
      `INSERT INTO retained_user_intents (id, session_id, seq, kind, content, content_hash, created_at)
       VALUES ('ri-1', 'session-v4', 1, 'user_message', 'Do not delete prod', ?, 40)`
    ).run('e'.repeat(64))
    expect(() =>
      db
        .prepare(
          `INSERT INTO retained_user_intents (id, session_id, seq, kind, content, content_hash, created_at)
           VALUES ('ri-dup', 'session-v4', 1, 'user_message', 'Duplicate seq', ?, 41)`
        )
        .run('f'.repeat(64))
    ).toThrow(/UNIQUE/i)

    db.prepare('DELETE FROM sessions WHERE id = ?').run('session-v4')
    expect(db.prepare('SELECT COUNT(*) FROM retained_user_intents').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM auxiliary_model_steps').pluck().get()).toBe(0)
  })

  it('user upgrades a 0006 database when 0007 applies, then sessions default modes and approval grants enforce scope and cascade', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v7-upgrade-'))
    paths.push(directory)

    const preUpgrade = new Database(join(directory, 'sessions.db'))
    try {
      createLegacySchema(preUpgrade, '0006_retained_intent_origins')
      preUpgrade
        .prepare(
          'INSERT INTO sessions (id, title, project_id, cwd, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, ?, 1, 1, 1)'
        )
        .run('session-v6', 'Pre-0007', 'proj-v6', '/tmp/proj-v6')
      preUpgrade
        .prepare(
          `INSERT INTO authorization_decisions (
             id, tx_id, session_id, tool_call_id, tool_name, args_sha256,
             decision, reason, actor, entry_hash, created_at
           ) VALUES ('dec-v6', 1, 'session-v6', 'call-1', 'Read', ?, 'auto_approved', 'Legacy', 'policy', ?, 10)`
        )
        .run('a'.repeat(64), 'b'.repeat(64))
      preUpgrade
        .prepare(
          `INSERT INTO session_taint (session_id, private_data_read, untrusted_external_ingested, tainted_at_tx, updated_at)
           VALUES ('session-v6', 1, 0, 2, 20)`
        )
        .run()
    } finally {
      preUpgrade.close()
    }

    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()

    const db = upgraded.connection
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    const migratedSession = db
      .prepare<[], { sandbox_mode: string; approval_mode: string }>(
        "SELECT sandbox_mode, approval_mode FROM sessions WHERE id = 'session-v6'"
      )
      .get()
    expect(migratedSession).toEqual({
      sandbox_mode: 'workspace-write',
      approval_mode: 'ask'
    })

    const migratedDecision = db
      .prepare<[], { approval_mode: string | null; grant_id: string | null }>(
        "SELECT approval_mode, grant_id FROM authorization_decisions WHERE id = 'dec-v6'"
      )
      .get()
    expect(migratedDecision).toEqual({
      approval_mode: null,
      grant_id: null
    })

    const migratedTaint = db
      .prepare<
        [],
        {
          sensitivity_tier: string
          tainted_turn_id: string | null
          declassified_at_tx: number | null
        }
      >(
        "SELECT sensitivity_tier, tainted_turn_id, declassified_at_tx FROM session_taint WHERE session_id = 'session-v6'"
      )
      .get()
    expect(migratedTaint).toEqual({
      sensitivity_tier: 'none',
      tainted_turn_id: null,
      declassified_at_tx: null
    })

    // Scope CHECK rejects workspace grant without project_id and global grant with session_id.
    const insertGrant = db.prepare(
      `INSERT INTO approval_grants (
         id, scope, session_id, branch_id, project_id, matcher_kind, matcher_value,
         canonical_cwd, schema_digest, created_tx, updated_tx, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 100, 100)`
    )
    expect(() =>
      insertGrant.run('g-bad-ws', 'workspace', null, null, null, 'file_dir', 'src', null, '')
    ).toThrow(/CHECK/i)
    expect(() =>
      insertGrant.run(
        'g-bad-global',
        'global',
        'session-v6',
        null,
        null,
        'mcp_tool',
        'srv:t',
        null,
        ''
      )
    ).toThrow(/CHECK/i)

    // Active unique index rejects duplicate active grant, while revoked rows do not collide.
    insertGrant.run(
      'g-sess-1',
      'session',
      'session-v6',
      'main',
      null,
      'bash_prefix',
      'pnpm test',
      '/tmp/proj-v6',
      ''
    )
    expect(() =>
      insertGrant.run(
        'g-sess-dup',
        'session',
        'session-v6',
        'main',
        null,
        'bash_prefix',
        'pnpm test',
        '/tmp/proj-v6',
        ''
      )
    ).toThrow(/UNIQUE/i)
    insertGrant.run(
      'g-ws-1',
      'workspace',
      null,
      null,
      'proj-v6',
      'file_dir',
      'src',
      '/tmp/proj-v6',
      ''
    )

    // Deleting the session cascades session-scoped grants while preserving workspace grants.
    db.prepare("DELETE FROM sessions WHERE id = 'session-v6'").run()
    expect(db.prepare('SELECT id FROM approval_grants').pluck().all()).toEqual(['g-ws-1'])
  })

  it('user upgrades a 0007 database when 0008 applies, then subagent constraints hold and session deletion prunes all CAS blobs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v8-upgrade-'))
    paths.push(directory)

    const preUpgrade = new Database(join(directory, 'sessions.db'))
    try {
      createLegacySchema(preUpgrade, '0007_governance_modes_and_grants')
      preUpgrade
        .prepare(
          'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
        )
        .run('session-v7', 'Pre-0008')
      preUpgrade
        .prepare(
          `INSERT INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
           VALUES ('turn-v7', 'session-v7', 'main', 1, 1, 1)`
        )
        .run()
      preUpgrade
        .prepare(
          `INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at)
           VALUES ('run-v7', 'session-v7', 'main', 'turn-v7', 1, 'req-v7', 'completed', 1)`
        )
        .run()
    } finally {
      preUpgrade.close()
    }

    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()

    const db = upgraded.connection
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    const blobs = new CasBlobStore(db)
    const historyV1 = blobs.putText('{"messages":[{"role":"user","parts":[]}]}', {
      encoding: 'json',
      txId: 1,
      now: 10
    })
    const historyV2 = blobs.putText('{"messages":[{"role":"assistant","parts":[]}]}', {
      encoding: 'json',
      txId: 2,
      now: 20
    })
    const eventBlob = blobs.putText('{"detail":"large subagent payload"}', {
      encoding: 'json',
      txId: 2,
      now: 21
    })

    const insertSubagentRun = db.prepare(
      `INSERT INTO subagent_runs (
         id, session_id, branch_id, parent_run_id, role, task,
         state, context_mode, max_steps, max_tool_calls, max_input_tokens, timeout_ms,
         worktree_state, history_blob_digest, created_tx, updated_tx, created_at, updated_at
       ) VALUES (?, 'session-v7', 'main', 'run-v7', 'coder', 'Implement feature',
                 ?, ?, 8, 24, 48000, 120000, ?, ?, 1, 1, 10, 10)`
    )

    // CHECK constraints reject invalid state, context_mode, and worktree_state values.
    expect(() =>
      insertSubagentRun.run('sr-bad-state', 'bogus', 'isolated', 'none', historyV1.digest)
    ).toThrow(/CHECK/i)
    expect(() =>
      insertSubagentRun.run('sr-bad-ctx', 'running', 'fresh', 'none', historyV1.digest)
    ).toThrow(/CHECK/i)
    expect(() =>
      insertSubagentRun.run('sr-bad-wt', 'running', 'isolated', 'bogus', historyV1.digest)
    ).toThrow(/CHECK/i)

    // Valid insert + history_blob_digest UPDATE fires subagent_runs_au_history.
    insertSubagentRun.run('sr-1', 'running', 'isolated', 'active', historyV1.digest)
    db.prepare('UPDATE subagent_runs SET history_blob_digest = ? WHERE id = ?').run(
      historyV2.digest,
      'sr-1'
    )
    expect(blobs.stat(historyV1.digest)?.refCount).toBe(0)
    expect(blobs.stat(historyV2.digest)?.refCount).toBe(1)

    // subagent_events enforces UNIQUE(subagent_run_id, seq) and references blobs.
    const insertEvent = db.prepare(
      `INSERT INTO subagent_events (
         id, subagent_run_id, session_id, seq, kind, payload_blob_digest, created_at
       ) VALUES (?, 'sr-1', 'session-v7', ?, 'progress', ?, 21)`
    )
    insertEvent.run('se-1', 1, eventBlob.digest)
    expect(() => insertEvent.run('se-dup', 1, null)).toThrow(/UNIQUE/i)

    // subagent_steering enforces valid status CHECK.
    const insertSteering = db.prepare(
      `INSERT INTO subagent_steering (
         id, subagent_run_id, session_id, text, status, created_tx, created_at
       ) VALUES (?, 'sr-1', 'session-v7', 'Wrap up', ?, 2, 22)`
    )
    insertSteering.run('st-1', 'pending')
    expect(() => insertSteering.run('st-bad', 'unknown')).toThrow(/CHECK/i)

    // Deleting the session cascades subagent rows and decrements every CAS blob ref_count to 0.
    db.prepare("DELETE FROM sessions WHERE id = 'session-v7'").run()
    expect(db.prepare('SELECT COUNT(*) FROM subagent_runs').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM subagent_events').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM subagent_steering').pluck().get()).toBe(0)
    expect(blobs.stat(historyV2.digest)?.refCount).toBe(0)
    expect(blobs.stat(eventBlob.digest)?.refCount).toBe(0)
    expect(blobs.pruneUnreferenced()).toBe(3)
    expect(db.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
  })

  it('user upgrades a 0008 database when 0009 applies, then code mode tables enforce constraints and session deletion prunes replay CAS blobs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-v9-upgrade-'))
    paths.push(directory)

    const preUpgrade = new Database(join(directory, 'sessions.db'))
    try {
      createLegacySchema(preUpgrade, '0008_subagent_runs_and_events')
      preUpgrade
        .prepare(
          'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
        )
        .run('session-v8', 'Pre-0009')
      preUpgrade
        .prepare(
          `INSERT INTO turns (id, session_id, branch_id, ordinal, created_tx, created_at)
           VALUES ('turn-v8', 'session-v8', 'main', 1, 1, 1)`
        )
        .run()
      preUpgrade
        .prepare(
          `INSERT INTO runs (id, session_id, branch_id, turn_id, attempt, request_id, status, started_at)
           VALUES ('run-v8', 'session-v8', 'main', 'turn-v8', 1, 'req-v8', 'completed', 1)`
        )
        .run()
    } finally {
      preUpgrade.close()
    }

    const upgraded = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(upgraded)
    await upgraded.initialize()

    const db = upgraded.connection
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    const blobs = new CasBlobStore(db)
    const logV1 = blobs.putText('{"epoch":1,"entries":[]}', {
      encoding: 'json',
      txId: 1,
      now: 10
    })
    const logV2 = blobs.putText('{"epoch":2,"entries":[{"seq":1}]}', {
      encoding: 'json',
      txId: 2,
      now: 20
    })

    // code_mode_store isolates keys by (session_id, branch_id, key).
    const insertStore = db.prepare(
      `INSERT INTO code_mode_store (session_id, branch_id, key, value_json, value_bytes, updated_tx, updated_at)
       VALUES ('session-v8', ?, ?, ?, ?, 1, 10)`
    )
    insertStore.run('main', 'cursor', '"v1"', 4)
    insertStore.run('branch-a', 'cursor', '"v2"', 4)
    expect(() => insertStore.run('main', 'cursor', '"dup"', 5)).toThrow(/UNIQUE|PRIMARY KEY/i)

    // code_mode_replay_logs enforces status CHECK and fires CAS ref_count triggers on update and cascade delete.
    const insertReplay = db.prepare(
      `INSERT INTO code_mode_replay_logs (
         id, session_id, branch_id, run_id, tool_call_id, code_hash, epoch, status,
         log_blob_digest, created_tx, updated_tx, created_at, updated_at
       ) VALUES (?, 'session-v8', 'main', 'run-v8', 'call-1', ?, 1, ?, ?, 1, 1, 10, 10)`
    )
    expect(() => insertReplay.run('cm-bad', 'a'.repeat(64), 'bogus', logV1.digest)).toThrow(
      /CHECK/i
    )

    insertReplay.run('cm-1', 'a'.repeat(64), 'paused_approval', logV1.digest)
    db.prepare(
      `UPDATE code_mode_replay_logs
       SET epoch = 2, status = 'completed', log_blob_digest = ?, updated_tx = 2, updated_at = 20
       WHERE id = 'cm-1'`
    ).run(logV2.digest)
    expect(blobs.stat(logV1.digest)?.refCount).toBe(0)
    expect(blobs.stat(logV2.digest)?.refCount).toBe(1)

    // Deleting the session cascades both tables and decrements replay CAS blob ref_count to 0.
    db.prepare("DELETE FROM sessions WHERE id = 'session-v8'").run()
    expect(db.prepare('SELECT COUNT(*) FROM code_mode_store').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM code_mode_replay_logs').pluck().get()).toBe(0)
    expect(blobs.stat(logV2.digest)?.refCount).toBe(0)
    expect(blobs.pruneUnreferenced()).toBe(2)
    expect(db.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
  })
})
