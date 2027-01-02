import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { computeArtifactHandle } from './artifact-chunker'
import { ArtifactHandleStore } from './artifact-handle-store'
import { CasBlobStore, GZIP_THRESHOLD_BYTES } from './cas-blobs'
import { SessionDatabase } from './database'

const databases: SessionDatabase[] = []
const paths: string[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) database.close()
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function openSessionDb(directory = ':memory:'): Promise<SessionDatabase> {
  const database = new SessionDatabase({ getUserDataPath: () => directory })
  await database.initialize()
  databases.push(database)
  return database
}

function seedSession(database: SessionDatabase, id: string): void {
  database.connection
    .prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, 1, 1, 1)'
    )
    .run(id, `Session ${id}`)
}

describe('CasBlobStore and ArtifactHandleStore', () => {
  it('user stores small and large blobs when deduplicating, then gzip applies above 2 KiB and ref counts track releases', async () => {
    const database = await openSessionDb()
    const blobs = new CasBlobStore(database.connection)

    const small = blobs.putText('short text', { now: 10 })
    expect(small.compression).toBe('none')
    expect(small.deduplicated).toBe(false)
    expect(small.refCount).toBe(1)
    expect(blobs.getText(small.digest)).toBe('short text')

    const largeText = `${'repeated diagnostic log entry alpha beta gamma\n'.repeat(200)}`
    expect(Buffer.byteLength(largeText, 'utf8')).toBeGreaterThan(GZIP_THRESHOLD_BYTES)
    const firstLarge = blobs.putText(largeText, { now: 20 })
    expect(firstLarge.compression).toBe('gzip')
    expect(firstLarge.storedBytes).toBeLessThan(firstLarge.rawBytes)
    expect(firstLarge.deduplicated).toBe(false)
    expect(blobs.getText(firstLarge.digest)).toBe(largeText)

    const duplicateLarge = blobs.putText(largeText, { now: 21 })
    expect(duplicateLarge.digest).toBe(firstLarge.digest)
    expect(duplicateLarge.deduplicated).toBe(true)
    expect(duplicateLarge.refCount).toBe(2)

    // Canonical JSON hashing deduplicates equivalent objects regardless of key ordering.
    const jsonA = blobs.putJson({ b: 2, a: 1 }, { now: 30 })
    const jsonB = blobs.putJson({ a: 1, b: 2 }, { now: 31 })
    expect(jsonB.digest).toBe(jsonA.digest)
    expect(jsonB.deduplicated).toBe(true)
    expect(blobs.getJson(jsonA.digest)).toEqual({ a: 1, b: 2 })

    // Releasing down to zero allows pruneUnreferenced to reclaim storage safely.
    expect(blobs.release(small.digest)).toBe(0)
    expect(blobs.release(firstLarge.digest)).toBe(1)
    expect(blobs.pruneUnreferenced()).toBe(1)
    expect(blobs.has(small.digest)).toBe(false)
    expect(blobs.has(firstLarge.digest)).toBe(true)
  })

  it('user indexes tool outputs when restarting, then handles support FTS5 search, slicing, regex, pinning, and isolation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-cas-restart-'))
    paths.push(directory)
    const database = await openSessionDb(directory)
    seedSession(database, 'session-a')
    seedSession(database, 'session-b')

    const lines = [
      ...Array.from({ length: 120 }, (_, i) => `line ${i + 1}: routine compiler step`),
      'line 121: CRITICAL_ERR_4091 database connection timeout in pool-alpha',
      ...Array.from({ length: 120 }, (_, i) => `line ${i + 122}: trailing summary entry`)
    ]
    const output = `${lines.join('\n')}\n`
    const expectedHandle = computeArtifactHandle(output)
    expect(expectedHandle).toMatch(/^[a-f0-9]{24}$/)

    const storeA = new ArtifactHandleStore(database.connection).createObservationBackingStore(
      'session-a'
    )
    storeA.put(expectedHandle, output, {
      toolName: 'Bash',
      toolCallId: 'call-1',
      kind: 'tool_output'
    })
    expect(storeA.pinHandles(new Set([expectedHandle, 'missing-handle']), 'ckpt-1')).toBe(1)

    // Reopen from disk to verify full restart durability.
    database.close()
    const reopened = await openSessionDb(directory)
    const reopenedA = new ArtifactHandleStore(reopened.connection).createObservationBackingStore(
      'session-a'
    )
    const reopenedB = new ArtifactHandleStore(reopened.connection).createObservationBackingStore(
      'session-b'
    )

    expect(reopenedA.has(expectedHandle)).toBe(true)
    expect(reopenedA.get(expectedHandle)).toBe(output)
    // Session B cannot observe Session A's artifact handles.
    expect(reopenedB.has(expectedHandle)).toBe(false)
    expect(reopenedB.get(expectedHandle)).toBeUndefined()
    expect(reopenedB.search('CRITICAL_ERR_4091')).toEqual([])

    // FTS5 search returns accurate line ranges, tool metadata, positive BM25 score, and tolerates punctuation.
    const hits = reopenedA.search('CRITICAL_ERR_4091 pool-alpha')
    expect(hits.length).toBeGreaterThanOrEqual(1)
    expect(hits[0]).toMatchObject({
      handle: expectedHandle,
      toolName: 'Bash'
    })
    expect(hits[0].startLine).toBeLessThanOrEqual(121)
    expect(hits[0].endLine).toBeGreaterThanOrEqual(121)
    expect(hits[0].snippet).toContain('CRITICAL_ERR_4091')
    expect(hits[0].score).toBeGreaterThan(0)

    // Line-range slicing and regex matching resolve accurately against the hydrated artifact.
    expect(reopenedA.readLines(expectedHandle, 120, 122)).toEqual({
      text: `${lines[119]}\n${lines[120]}\n${lines[121]}`,
      totalLines: 241,
      startLine: 120,
      endLine: 122
    })
    expect(reopenedA.searchRegex(expectedHandle, 'CRITICAL_ERR_\\d+')).toEqual([
      { line: 121, text: lines[120] }
    ])

    // Deleting session-a cascades artifact_handles, artifact_chunks, FTS5 index, and blob ref_count.
    reopened.connection.prepare('DELETE FROM sessions WHERE id = ?').run('session-a')
    expect(
      reopened.connection
        .prepare(
          'SELECT rowid FROM artifact_chunks_fts WHERE artifact_chunks_fts MATCH \'"CRITICAL_ERR_4091"\''
        )
        .all()
    ).toEqual([])
    expect(new CasBlobStore(reopened.connection).pruneUnreferenced()).toBe(1)
  })

  it('user reads verified blobs when cached, then LRU serves hits and evicts on prune', async () => {
    const database = await openSessionDb()
    expect(database.connection.pragma('cache_size', { simple: true })).toBe(-65536)

    const writer = new CasBlobStore(database.connection)
    const reader = new CasBlobStore(database.connection)

    const validPayload = `${'immutable verified cas payload line\n'.repeat(180)}`
    const validRef = writer.putText(validPayload, { now: 100 })
    expect(validRef.compression).toBe('gzip')

    // First verified read decompresses, verifies SHA-256, and populates the connection-scoped LRU.
    expect(reader.getVerifiedText(validRef.digest)).toBe(validPayload)
    expect(writer.getVerifiedText(validRef.digest)).toBe(validPayload)

    // Pre-read disk tampering must never be cached by putText and must fail closed on getVerifiedText.
    const tamperedRef = writer.putText('authentic payload before disk bit-rot', { now: 110 })
    database.connection
      .prepare(
        "UPDATE blobs SET payload = CAST('corrupted' AS BLOB), compression = 'none' WHERE digest = ?"
      )
      .run(tamperedRef.digest)
    expect(() => reader.getVerifiedText(tamperedRef.digest)).toThrow(/digest/i)
    expect(() => reader.getVerifiedText(tamperedRef.digest)).toThrow(/digest/i)

    // Releasing and pruning evicts the cached entry from the connection-scoped LRU immediately.
    expect(writer.release(validRef.digest)).toBe(0)
    expect(writer.pruneUnreferenced()).toBe(1)
    expect(reader.getVerifiedText(validRef.digest)).toBeUndefined()
    expect(reader.getText(validRef.digest)).toBeUndefined()
  })
})
