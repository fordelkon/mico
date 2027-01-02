import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { SessionDatabase } from './database'

describe('SessionDatabase', () => {
  const databases: SessionDatabase[] = []
  const directories: string[] = []

  afterEach(async () => {
    for (const database of databases.splice(0)) database.close()
    await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('user opens the session database when the path is the in-memory sentinel, then no files are created on disk', async () => {
    const database = new SessionDatabase({ getUserDataPath: () => ':memory:' })
    databases.push(database)

    await database.initialize()

    database.connection
      .prepare(
        'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('session-1', 'Session', 1, 1, 1)
    // The sentinel must never leak to the filesystem as a directory or database file.
    expect(existsSync(':memory:')).toBe(false)
    expect(existsSync(join(':memory:', 'sessions.db'))).toBe(false)
  })

  it('user backs up the session database when exporting data, then backup creates a restorable SQLite copy', async () => {
    const source = new SessionDatabase({ getUserDataPath: () => ':memory:' })
    databases.push(source)
    await source.initialize()
    source.connection
      .prepare(
        'INSERT INTO sessions (id, title, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('session-backup', 'Backed Up', 1, 1, 1)

    const backupDir = await mkdtemp(join(tmpdir(), 'mico-session-backup-'))
    directories.push(backupDir)
    await source.backup(join(backupDir, 'sessions.db'))

    const restored = new SessionDatabase({ getUserDataPath: () => backupDir })
    databases.push(restored)
    await restored.initialize()
    expect(restored.connection.prepare('SELECT id, title FROM sessions').all()).toEqual([
      { id: 'session-backup', title: 'Backed Up' }
    ])
  })

  it('user initializes the session database when no path provider is supplied, then initialization rejects explicitly', async () => {
    const database = new SessionDatabase()
    databases.push(database)
    await expect(database.initialize()).rejects.toThrow(
      'Session database requires getUserDataPath to be supplied.'
    )
  })
})
