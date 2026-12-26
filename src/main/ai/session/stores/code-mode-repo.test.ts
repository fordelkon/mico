import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CasBlobStore } from '@main/data/cas-blob-store'
import { SessionDatabase } from '@main/data/sessions/database'
import {
  type CodeModeStoredReplayRecord,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES
} from '@mico/coding-agent'
import { afterEach, describe, expect, it } from 'vitest'

import { SqliteSessionStore } from '../sqlite-session-store'

const databases: SessionDatabase[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) database.close()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createStoreFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'mico-code-mode-repo-'))
  tempDirs.push(dir)
  const database = new SessionDatabase({ getUserDataPath: () => dir })
  databases.push(database)
  await database.initialize()
  const store = new SqliteSessionStore({ database })
  const session = store.createSession({
    title: 'Code Mode Store',
    defaultProfile: null,
    projectId: 'proj-cm',
    cwd: dir
  })
  return { database, store, session }
}

function makeReplayRecord(
  overrides: Partial<CodeModeStoredReplayRecord> = {}
): CodeModeStoredReplayRecord {
  return {
    runId: 'cm-call-1',
    phase: 'paused_approval',
    epoch: 1,
    fingerprint: 'fp-1234',
    seed: 42,
    baseEpochMs: 1_700_000_000_000,
    entries: [
      {
        seq: 1,
        requestDigest: 'd'.repeat(64),
        requestJson: { kind: 'tool', toolName: 'Read', args: { file_path: 'a.ts' } },
        value: { content: 'hello' },
        isError: false
      }
    ],
    taint: { privateRead: true, untrustedIngested: false },
    updatedAt: 1_700_000_001_000,
    ...overrides
  }
}

describe('CodeModeStoreRepo and CodeModeReplayRepo', () => {
  it('user reads writes batches and deletes keys across branches when using CodeModeStoreRepo, then branches stay isolated and audits persist', async () => {
    const { database, store, session } = await createStoreFixture()
    const mainStore = store.getCodeModeStore(session.id, 'main')
    const branchStore = store.getCodeModeStore(session.id, 'feature-a')

    await mainStore.set('alpha', { count: 1 })
    await mainStore.set('alpha/sub', [1, 2, 3])
    await branchStore.set('alpha', { count: 99 })

    expect(await mainStore.get('alpha')).toEqual({ count: 1 })
    expect(await branchStore.get('alpha')).toEqual({ count: 99 })
    expect(await mainStore.keys()).toEqual(['alpha', 'alpha/sub'])
    expect(await mainStore.keys('alpha/')).toEqual(['alpha/sub'])
    expect(await mainStore.snapshot()).toEqual({
      alpha: { count: 1 },
      'alpha/sub': [1, 2, 3]
    })

    await mainStore.applyBatch([
      { op: 'set', key: 'beta', value: 'ok' },
      { op: 'delete', key: 'alpha/sub' }
    ])
    expect(await mainStore.snapshot()).toEqual({
      alpha: { count: 1 },
      beta: 'ok'
    })
    expect(await mainStore.delete('beta')).toBe(true)
    expect(await mainStore.delete('missing')).toBe(false)

    const auditCount = database.connection
      .prepare<[string], number>(
        "SELECT COUNT(*) FROM audit_journal WHERE session_id = ? AND action = 'code_mode_store_updated'"
      )
      .pluck()
      .get(session.id)
    expect(auditCount).toBeGreaterThanOrEqual(4)
  })

  it('user exceeds per-key key-count or branch-size limits when writing to CodeModeStoreRepo, then batch rolls back atomically', async () => {
    const { store, session } = await createStoreFixture()
    const kv = store.getCodeModeStore(session.id, 'main')

    // Per-key 64 KiB cap rejects atomically without committing earlier mutations in the same batch.
    const oversizedValue = 'x'.repeat(MAX_CODE_MODE_STORE_KEY_BYTES + 16)
    expect(() =>
      kv.applyBatch([
        { op: 'set', key: 'valid-before-overflow', value: 'should-rollback' },
        { op: 'set', key: 'too-big', value: oversizedValue }
      ])
    ).toThrow(/per-key limit/i)
    expect(await kv.get('valid-before-overflow')).toBeUndefined()

    // Branch 512 KiB cap rejects atomically.
    const chunk = 'a'.repeat(60 * 1024)
    const overflowBranchMutations = Array.from({ length: 10 }, (_, idx) => ({
      op: 'set' as const,
      key: `chunk-${idx}`,
      value: chunk
    }))
    expect(() => kv.applyBatch(overflowBranchMutations)).toThrow(/branch store size/i)
    expect(await kv.keys()).toEqual([])
    expect(MAX_CODE_MODE_STORE_TOTAL_BYTES).toBe(512 * 1024)

    // 64-key per-branch cap rejects the 65th distinct key.
    const maxKeyBatch = Array.from({ length: MAX_CODE_MODE_STORE_KEYS }, (_, idx) => ({
      op: 'set' as const,
      key: `k-${String(idx).padStart(2, '0')}`,
      value: idx
    }))
    await kv.applyBatch(maxKeyBatch)
    expect(await kv.keys()).toHaveLength(MAX_CODE_MODE_STORE_KEYS)
    expect(() => kv.set('k-65', 'overflow')).toThrow(/maximum branch key limit/i)
    expect(await kv.get('k-65')).toBeUndefined()
  })

  it('user saves updates reloads and cascades CodeModeReplayRepo logs when persisting cm_log, then CAS blob ref counts stay exact', async () => {
    const { database, store, session } = await createStoreFixture()
    const blobs = new CasBlobStore(database.connection)
    const replay = store.getCodeModeReplayStore(session.id, { branchId: 'main' })

    const paused = makeReplayRecord()
    await replay.save(paused)
    expect(await replay.load(paused.runId)).toEqual(paused)

    const digestV1 = database.connection
      .prepare<[string], string>('SELECT log_blob_digest FROM code_mode_replay_logs WHERE id = ?')
      .pluck()
      .get(paused.runId)
    expect(digestV1).toBeTruthy()
    expect(blobs.stat(digestV1!)?.refCount).toBe(1)

    // Re-saving identical record must not inflate blob ref_count.
    await replay.save(paused)
    expect(blobs.stat(digestV1!)?.refCount).toBe(1)

    // Updating to completed phase replaces log_blob_digest and decrements old blob ref_count via trigger.
    const completed = makeReplayRecord({
      phase: 'completed',
      epoch: 2,
      entries: [
        ...paused.entries,
        {
          seq: 2,
          requestDigest: 'e'.repeat(64),
          requestJson: { kind: 'tool', toolName: 'Write', args: { file_path: 'b.ts' } },
          value: { path: 'b.ts' },
          isError: false
        }
      ],
      updatedAt: 1_700_000_002_000
    })
    await replay.save(completed)
    expect(await replay.load(completed.runId)).toEqual(completed)

    const digestV2 = database.connection
      .prepare<[string], string>('SELECT log_blob_digest FROM code_mode_replay_logs WHERE id = ?')
      .pluck()
      .get(completed.runId)
    expect(digestV2).not.toBe(digestV1)
    expect(blobs.stat(digestV1!)?.refCount).toBe(0)
    expect(blobs.stat(digestV2!)?.refCount).toBe(1)

    // Deleting the session cascades replay rows, decrements remaining blob ref_count via trigger, and prunes unreferenced blobs.
    store.deleteSession(session.id)
    expect(blobs.stat(digestV1!)).toBeUndefined()
    expect(blobs.stat(digestV2!)).toBeUndefined()
    expect(database.connection.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
  })
})
