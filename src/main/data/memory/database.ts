import { chmod } from 'node:fs/promises'
import { join } from 'node:path'

import Database from 'better-sqlite3'

import { SqliteDatabase } from '../sqlite-database'
import { memoryMigrations } from './migrations'

interface MemoryDatabaseOptions {
  /** Directory hosting `memory.db`, or `':memory:'` for an isolated in-memory database. */
  directory: string
  openDatabase?: (path: string) => Database.Database
}

async function restrictDatabaseFilePermissions(dbPath: string): Promise<void> {
  if (process.platform === 'win32') return
  const targets = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
  for (const target of targets) {
    try {
      await chmod(target, 0o600)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
  }
}

/**
 * MVCC bi-temporal SQLite storage handle for persistent memory (`memory.db`).
 * Applies WAL mode, `busy_timeout = 5000`, `mmap_size = 0`, FTS5 indexing, and
 * owner-only `0o600` file permissions on POSIX.
 */
class MemoryDatabase {
  readonly #directory: string
  readonly #openDatabase: (path: string) => Database.Database
  #sqlite: SqliteDatabase | undefined

  constructor(options: MemoryDatabaseOptions) {
    this.#directory = options.directory
    this.#openDatabase = options.openDatabase ?? ((path) => new Database(path))
  }

  get dbPath(): string {
    return this.#directory === ':memory:' ? ':memory:' : join(this.#directory, 'memory.db')
  }

  get isInitialized(): boolean {
    return this.#sqlite !== undefined
  }

  get connection(): Database.Database {
    if (!this.#sqlite) throw new Error('Memory database is not initialized.')
    return this.#sqlite.connection
  }

  async initialize(): Promise<void> {
    if (this.#sqlite) return

    const path = this.dbPath
    const sqlite = await SqliteDatabase.open({
      path,
      migrations: memoryMigrations,
      migrationTable: 'memory_schema_migrations',
      label: 'Memory',
      extraPragmas: ['busy_timeout = 5000', 'mmap_size = 0'],
      open: this.#openDatabase
    })
    try {
      if (path !== ':memory:') {
        await restrictDatabaseFilePermissions(path)
      }
      this.#sqlite = sqlite
    } catch (error) {
      sqlite.close()
      throw error
    }
  }

  transaction<T>(operation: () => T): T {
    if (!this.#sqlite) throw new Error('Memory database is not initialized.')
    return this.#sqlite.transaction(operation)
  }

  close(): void {
    this.#sqlite?.close()
    this.#sqlite = undefined
  }
}

export type { MemoryDatabaseOptions }
export { MemoryDatabase }
