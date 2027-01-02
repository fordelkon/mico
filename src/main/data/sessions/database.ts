import { join } from 'node:path'

import type Database from 'better-sqlite3'

import { SqliteDatabase } from '../sqlite-database'
import { sessionMigrations } from './migrations'

type SessionDatabaseDependencies = {
  getUserDataPath?: () => string
}

const defaultDependencies: Required<SessionDatabaseDependencies> = {
  getUserDataPath: () => {
    throw new Error('Session database requires getUserDataPath to be supplied.')
  }
}

class SessionDatabase {
  private readonly dependencies: Required<SessionDatabaseDependencies>
  private sqlite: SqliteDatabase | undefined

  constructor(dependencies: SessionDatabaseDependencies = {}) {
    this.dependencies = { ...defaultDependencies, ...dependencies }
  }

  get isOpen(): boolean {
    return Boolean(this.sqlite?.connection.open)
  }

  get connection(): Database.Database {
    if (!this.sqlite) throw new Error('Session database is not initialized.')
    return this.sqlite.connection
  }

  async initialize(): Promise<void> {
    if (this.sqlite) return

    const userDataPath = this.dependencies.getUserDataPath()
    // ':memory:' selects a private in-memory database; no directory or file is created.
    this.sqlite = await SqliteDatabase.open({
      path: userDataPath === ':memory:' ? ':memory:' : join(userDataPath, 'sessions.db'),
      migrations: sessionMigrations,
      migrationTable: 'session_schema_migrations',
      label: 'Session',
      // Override the base 16 MiB cache to 64 MiB for multi-turn CAS + session journal workloads.
      extraPragmas: ['cache_size = -65536']
    })
  }

  async backup(destinationPath: string): Promise<void> {
    await this.connection.backup(destinationPath)
  }

  transaction<T>(operation: () => T): T {
    if (!this.sqlite) throw new Error('Session database is not initialized.')
    return this.sqlite.transaction(operation)
  }

  close(): void {
    this.sqlite?.close()
    this.sqlite = undefined
  }
}

export { SessionDatabase }
