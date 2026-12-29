import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'

import { prepareCached, SqliteDatabase } from './sqlite-database'

const probeMigrations = [
  { id: '0001_probe', sql: 'CREATE TABLE log (id TEXT NOT NULL);' },
  { id: '0002_probe', sql: "INSERT INTO log (id) VALUES ('0002');" }
]

const stores: SqliteDatabase[] = []
const directories: string[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) {
    if (store.connection.open) store.close()
  }
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function openStore(path: string, migrations = probeMigrations): Promise<SqliteDatabase> {
  const store = await SqliteDatabase.open({
    path,
    migrations,
    migrationTable: 'store_schema_migrations',
    label: 'Store'
  })
  stores.push(store)
  return store
}

describe('SqliteDatabase', () => {
  it('user opens a store database when migrations are pending, then each is applied exactly once in order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sqlite-'))
    directories.push(root)
    const path = join(root, 'store.db')

    const first = await openStore(path)
    first.close()
    const reopened = await openStore(path)

    // SAFETY: the migration table stores exactly the id column selected above.
    const appliedRows = reopened.connection
      .prepare('SELECT id FROM store_schema_migrations ORDER BY id')
      .all() as Array<{ id: string }>
    expect(appliedRows.map((row) => row.id)).toEqual(['0001_probe', '0002_probe'])
    expect(reopened.connection.prepare('SELECT count(*) AS count FROM log').get()).toEqual({
      count: 1
    })
  })

  it('user opens a store database when it contains an unknown applied migration, then startup fails naming it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sqlite-'))
    directories.push(root)
    const path = join(root, 'store.db')
    const current = await openStore(path)
    current.close()
    // A newer build recorded a migration this build does not know about.
    const newer = new Database(path)
    newer
      .prepare("INSERT INTO store_schema_migrations (id, applied_at) VALUES ('9999_future', 1)")
      .run()
    newer.close()

    await expect(openStore(path)).rejects.toThrow(
      'Store database contains unknown migration 9999_future.'
    )
  })

  it('user opens a disk database when hardened pragmas apply, then mmap is disabled with memory temp store, 16 MiB cache, and busy timeout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sqlite-pragmas-'))
    directories.push(root)
    const path = join(root, 'store.db')

    const store = await openStore(path)

    expect(store.connection.pragma('busy_timeout', { simple: true })).toBe(5000)
    expect(store.connection.pragma('mmap_size', { simple: true })).toBe(0)
    expect(store.connection.pragma('temp_store', { simple: true })).toBe(2)
    expect(store.connection.pragma('cache_size', { simple: true })).toBe(-16384)
    expect(store.connection.pragma('auto_vacuum', { simple: true })).toBe(2)
  })

  it('user executes repeated queries when prepareCached is used, then statements reuse per connection', async () => {
    const store = await openStore(':memory:')
    const firstStmt = prepareCached<[], { id: string }>(store.connection, 'SELECT id FROM log')
    const secondStmt = prepareCached<[], { id: string }>(store.connection, 'SELECT id FROM log')
    const otherStmt = prepareCached<[], { count: number }>(
      store.connection,
      'SELECT COUNT(*) AS count FROM log'
    )

    expect(secondStmt).toBe(firstStmt)
    expect(otherStmt).not.toBe(firstStmt)
    expect(secondStmt.all()).toEqual([{ id: '0002' }])
  })

  it.skipIf(process.platform === 'win32')(
    'user opens a disk database on POSIX when initializing, then database files receive owner-only 0o600 permissions',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'sqlite-perms-'))
      directories.push(root)
      const path = join(root, 'store.db')

      await openStore(path)

      const dbStat = await stat(path)
      expect(dbStat.mode & 0o777).toBe(0o600)
    }
  )

  it('user opens an in-memory database when path is :memory:, then hardened pragmas apply without creating disk files', async () => {
    const store = await openStore(':memory:')

    expect(store.connection.pragma('busy_timeout', { simple: true })).toBe(5000)
    expect(store.connection.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(store.connection.pragma('temp_store', { simple: true })).toBe(2)
    expect(store.connection.pragma('cache_size', { simple: true })).toBe(-16384)
    expect(existsSync(':memory:')).toBe(false)
  })

  it('user runs a migration when afterSql fails, then DDL and backfill roll back atomically without recording the migration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sqlite-aftersql-'))
    directories.push(root)
    const path = join(root, 'store.db')

    const failingMigrations = [
      { id: '0001_base', sql: 'CREATE TABLE items (id TEXT PRIMARY KEY NOT NULL);' },
      {
        id: '0002_backfill',
        sql: 'ALTER TABLE items ADD COLUMN tag TEXT;',
        afterSql: (sqlite: Database.Database) => {
          sqlite.prepare("INSERT INTO items (id, tag) VALUES ('one', 'draft')").run()
          throw new Error('Synthetic backfill failure')
        }
      }
    ]

    await expect(openStore(path, failingMigrations)).rejects.toThrow('Synthetic backfill failure')

    const recovered = await openStore(path, [failingMigrations[0]])
    const applied = recovered.connection
      .prepare('SELECT id FROM store_schema_migrations ORDER BY id')
      .pluck()
      .all()
    expect(applied).toEqual(['0001_base'])
    // SAFETY: PRAGMA table_info returns schema-fixed column metadata objects.
    const columns = (
      recovered.connection.pragma('table_info(items)') as Array<{ name: string }>
    ).map((column) => column.name)
    expect(columns).toEqual(['id'])
    expect(recovered.connection.prepare('SELECT * FROM items').all()).toEqual([])
  })
})
