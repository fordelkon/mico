import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { SessionDatabase } from './database'

describe('SessionDatabase', () => {
  let database: SessionDatabase | undefined
  afterEach(() => database?.close())
  it('user opens the session database when the path is the in-memory sentinel, then no files are created on disk', async () => {
    database = new SessionDatabase({ getUserDataPath: () => ':memory:' })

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

  it('user initializes the session database when no path provider is supplied, then initialization rejects explicitly', async () => {
    database = new SessionDatabase()
    await expect(database.initialize()).rejects.toThrow(
      'Session database requires getUserDataPath to be supplied.'
    )
  })
})
