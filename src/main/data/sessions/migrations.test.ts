import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'

import { SqliteDatabase } from '../sqlite-database'
import { SessionDatabase } from './database'
import { sessionMigrations } from './migrations'

const databases: SessionDatabase[] = []
const paths: string[] = []
afterEach(async () => {
  for (const database of databases.splice(0)) database.close()
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function openAtPreCheckpointSchema(path: string) {
  return SqliteDatabase.open({
    path,
    migrations: sessionMigrations.slice(
      0,
      sessionMigrations.findIndex((migration) => migration.id === '0007_tool_execution_journal') + 1
    ),
    migrationTable: 'session_schema_migrations',
    label: 'Session'
  })
}

describe('Session migrations', () => {
  it('user reopens when the journal schema upgrades, then event bytes and indexes survive', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-checkpoint-migration-'))
    paths.push(directory)
    const path = join(directory, 'sessions.db')
    const legacy = await openAtPreCheckpointSchema(path)
    try {
      legacy.connection.exec(`
        INSERT INTO sessions (id, title, default_execution_profile_json, created_at, updated_at, last_activity_at)
        VALUES ('session-1', 'Legacy', NULL, 1, 1, 1);
        INSERT INTO turns (id, session_id, ordinal, created_at) VALUES ('turn-1', 'session-1', 1, 1);
        INSERT INTO runs (id, session_id, turn_id, attempt, status, started_at)
          VALUES ('run-1', 'session-1', 'turn-1', 1, 'completed', 1);
      `)
      const payloadJson =
        '{"attempt":1,"profile":{"configurationDigest":"digest","modelEntryId":"model","modelId":"model","providerId":"provider","thinkingEffort":"default"},"requestId":"request-1"}'
      legacy.connection
        .prepare(
          `INSERT INTO runtime_events (id, session_id, run_id, session_sequence, kind, payload_json, payload_digest, created_at)
           VALUES ('event-1', 'session-1', 'run-1', 1, 'run_started', ?, ?, 1)`
        )
        .run(payloadJson, digest(payloadJson))
    } finally {
      legacy.close()
    }
    const before = new Database(path)
    const storedRows = before
      .prepare('SELECT * FROM runtime_events ORDER BY session_sequence')
      .all()
    before.close()

    const reopened = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(reopened)
    await reopened.initialize()

    expect(
      reopened.connection.prepare('SELECT * FROM runtime_events ORDER BY session_sequence').all()
    ).toEqual(storedRows)
    expect(
      reopened.connection
        .prepare('SELECT checkpoint_event_id FROM turns WHERE id = ?')
        .get('turn-1')
    ).toEqual({ checkpoint_event_id: null })

    // SAFETY: sqlite_master rows are schema-fixed { name } records.
    const indexes = reopened.connection
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runtime_events'"
      )
      .all()
      .map((row) => {
        // SAFETY: the fixed sqlite_master query selects only the name column.
        return (row as { name: string }).name
      })
    expect(indexes).toEqual(
      expect.arrayContaining([
        'runtime_events_run_id',
        'runtime_events_session_id',
        'runtime_events_run_request_id',
        'runtime_events_model_step',
        'runtime_events_tool_start',
        'runtime_events_tool_settlement',
        'runtime_events_context_checkpoint',
        'runtime_events_steering'
      ])
    )
  })

  it('user stores checkpoints when coverage differs, then duplicate boundaries are rejected', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-checkpoint-unique-'))
    paths.push(directory)
    const path = join(directory, 'sessions.db')
    const legacy = await openAtPreCheckpointSchema(path)
    try {
      legacy.connection.exec(`
        INSERT INTO sessions (id, title, default_execution_profile_json, created_at, updated_at, last_activity_at)
        VALUES ('session-1', 'Legacy', NULL, 1, 1, 1);
        INSERT INTO turns (id, session_id, ordinal, created_at) VALUES ('turn-1', 'session-1', 1, 1);
        INSERT INTO runs (id, session_id, turn_id, attempt, status, started_at)
          VALUES ('run-1', 'session-1', 'turn-1', 1, 'completed', 1);
      `)
    } finally {
      legacy.close()
    }

    const reopened = new SessionDatabase({ getUserDataPath: () => directory })
    databases.push(reopened)
    await reopened.initialize()
    const insertCheckpoint = reopened.connection.prepare(
      `INSERT INTO runtime_events (id, session_id, run_id, session_sequence, kind, payload_json, payload_digest, created_at)
       VALUES (?, 'session-1', 'run-1', ?, 'context_checkpoint_recorded', ?, ?, 2)`
    )
    const first = checkpointPayloadJson(1)
    insertCheckpoint.run('event-2', 2, first, digest(first))
    const second = checkpointPayloadJson(1)
    expect(() => insertCheckpoint.run('event-3', 3, second, digest(second))).toThrow(/UNIQUE/i)
    const differentBoundary = checkpointPayloadJson(2)
    insertCheckpoint.run('event-4', 4, differentBoundary, digest(differentBoundary))
  })

  it('user keeps v6 events when the schema migrates, then the reopened log accepts journal events', async () => {
    const userDataPath = await mkdtemp(join(tmpdir(), 'mico-session-migration-'))
    paths.push(userDataPath)
    let legacy: Database.Database | undefined
    try {
      legacy = new Database(join(userDataPath, 'sessions.db'))
      legacy.exec(
        'CREATE TABLE session_schema_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)'
      )
      for (const migration of sessionMigrations.slice(0, 6)) {
        legacy.exec(migration.sql)
        legacy
          .prepare('INSERT INTO session_schema_migrations (id, applied_at) VALUES (?, ?)')
          .run(migration.id, 1)
      }
      legacy
        .prepare(
          'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run('session-1', 'Session', 1, 1, 1)
      legacy
        .prepare('INSERT INTO turns (id, session_id, ordinal, created_at) VALUES (?, ?, ?, ?)')
        .run('turn-1', 'session-1', 1, 1)
      legacy
        .prepare(
          'INSERT INTO runs (id, session_id, turn_id, attempt, status, started_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run('run-1', 'session-1', 'turn-1', 1, 'completed', 1)
      const insert = legacy.prepare(
        'INSERT INTO runtime_events (id, session_id, run_id, session_sequence, kind, payload_json, payload_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      insert.run(
        'legacy-event',
        'session-1',
        'run-1',
        1,
        'user_message_recorded',
        '{"message":"kept"}',
        'legacy-digest',
        1
      )
      insert.run(
        'legacy-step',
        'session-1',
        'run-1',
        2,
        'agent_step_recorded',
        '{"step":{"index":1}}',
        'step-digest',
        2
      )
      insert.run(
        'legacy-context',
        'session-1',
        'run-1',
        3,
        'turn_context_recorded',
        '{"messages":[]}',
        'context-digest',
        3
      )
      legacy.close()

      const first = new SessionDatabase({ getUserDataPath: () => userDataPath })
      databases.push(first)
      await first.initialize()

      expect(
        first.connection.prepare('SELECT * FROM runtime_events WHERE id = ?').get('legacy-event')
      ).toEqual({
        id: 'legacy-event',
        session_id: 'session-1',
        run_id: 'run-1',
        session_sequence: 1,
        kind: 'user_message_recorded',
        payload_json: '{"message":"kept"}',
        payload_digest: 'legacy-digest',
        created_at: 1
      })
      first.connection
        .prepare(
          'INSERT INTO runtime_events (id, session_id, run_id, session_sequence, kind, payload_json, payload_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run('event-1', 'session-1', 'run-1', 4, 'model_step_accepted', '{"index":1}', 'digest', 1)

      expect(
        first.connection
          .prepare('SELECT kind FROM runtime_events WHERE id = ?')
          .pluck()
          .get('event-1')
      ).toBe('model_step_accepted')
      expect(
        first.connection
          .prepare('SELECT id FROM session_schema_migrations WHERE id = ?')
          .pluck()
          .get('0007_tool_execution_journal')
      ).toBe('0007_tool_execution_journal')
      first.close()

      const reopened = new SessionDatabase({ getUserDataPath: () => userDataPath })
      databases.push(reopened)
      await reopened.initialize()
      expect(
        reopened.connection
          .prepare(
            "SELECT id,session_sequence,payload_json,payload_digest FROM runtime_events WHERE id IN ('legacy-step','legacy-context') ORDER BY session_sequence"
          )
          .all()
      ).toEqual([
        {
          id: 'legacy-step',
          session_sequence: 2,
          payload_json: '{"step":{"index":1}}',
          payload_digest: 'step-digest'
        },
        {
          id: 'legacy-context',
          session_sequence: 3,
          payload_json: '{"messages":[]}',
          payload_digest: 'context-digest'
        }
      ])
      expect(() =>
        reopened.connection
          .prepare(
            'INSERT INTO runtime_events (id,session_id,run_id,session_sequence,kind,payload_json,payload_digest,created_at) VALUES (?,?,?,?,?,?,?,?)'
          )
          .run(
            'duplicate',
            'session-1',
            'run-1',
            5,
            'model_step_accepted',
            '{"index":1}',
            'digest',
            1
          )
      ).toThrow(/UNIQUE/)
    } finally {
      if (legacy?.open) legacy.close()
    }
  })
})

function checkpointPayloadJson(throughSequence: number): string {
  const payload = {
    coverage: { throughSequence },
    sourceDigest: 'a'.repeat(64),
    summary: 'Summary.',
    trigger: 'manual'
  }
  return JSON.stringify(
    Object.fromEntries(Object.entries(payload).sort(([left], [right]) => left.localeCompare(right)))
  )
}
