import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'

import { MemoryDatabase } from './database'

const TableNameRowSchema = z.object({ name: z.string() })
const PragmaNumberSchema = z.number()
const FtsMatchRowSchema = z.object({ entry_id: z.string() })

describe('MemoryDatabase', () => {
  const databases: MemoryDatabase[] = []
  const directories: string[] = []

  afterEach(async () => {
    for (const database of databases.splice(0)) database.close()
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
    )
  })

  it('user opens the memory database when the path is :memory:, then all MVCC tables and FTS5 exist without disk files', async () => {
    const database = new MemoryDatabase({ directory: ':memory:' })
    databases.push(database)

    await database.initialize()

    const tableRows = z
      .array(TableNameRowSchema)
      .parse(
        database.connection
          .prepare("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name")
          .all()
      )
    const tableNames = tableRows.map(({ name }) => name)
    expect(tableNames).toEqual(
      expect.arrayContaining([
        'memory_meta',
        'memory_commits',
        'memory_entries',
        'memory_versions',
        'memory_evidence',
        'memory_tombstones',
        'memory_relations',
        'memory_fts',
        'memory_recall_log',
        'memory_schema_migrations'
      ])
    )

    const busyTimeout = PragmaNumberSchema.parse(
      database.connection.pragma('busy_timeout', { simple: true })
    )
    expect(busyTimeout).toBe(5000)

    database.connection
      .prepare(
        'INSERT INTO memory_fts (entry_id, scope, project_id, key_tokens, summary_tokens, content_tokens) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('entry-1', 'project', 'proj-a', 'cache policy', '缓存 存失 失效', 'ttl expiry')

    const hits = z
      .array(FtsMatchRowSchema)
      .parse(
        database.connection
          .prepare('SELECT entry_id FROM memory_fts WHERE memory_fts MATCH ?')
          .all('缓存')
      )
    expect(hits).toEqual([{ entry_id: 'entry-1' }])

    expect(existsSync(':memory:')).toBe(false)
    expect(existsSync(join(':memory:', 'memory.db'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')(
    'user opens the memory database on POSIX when persisting to disk, then memory.db has 0o600 permissions and mmap disabled',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'mico-memory-db-'))
      directories.push(directory)
      const database = new MemoryDatabase({ directory })
      databases.push(database)

      await database.initialize()

      const mmapSize = PragmaNumberSchema.parse(
        database.connection.pragma('mmap_size', { simple: true })
      )
      expect(mmapSize).toBe(0)
      const dbStat = await stat(join(directory, 'memory.db'))
      expect(dbStat.mode & 0o777).toBe(0o600)
    }
  )

  it('user initializes a database with an unknown migration when opening memory.db, then startup fails safely', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mico-memory-db-unknown-'))
    directories.push(directory)
    const first = new MemoryDatabase({ directory })
    databases.push(first)
    await first.initialize()
    first.connection
      .prepare('INSERT INTO memory_schema_migrations (id, applied_at) VALUES (?, ?)')
      .run('9999_future_schema', Date.now())
    first.close()

    const second = new MemoryDatabase({ directory })
    databases.push(second)
    await expect(second.initialize()).rejects.toThrow(/unknown migration 9999_future_schema/i)
  })
})
