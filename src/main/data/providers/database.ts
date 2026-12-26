import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import Database from 'better-sqlite3'

import { SqliteDatabase } from '../sqlite-database'
import { providerMigrations } from './migrations'

type ProviderDatabaseDependencies = {
  getUserDataPath?: () => string
  openDatabase?: (path: string) => Database.Database
}

const defaultDependencies: Required<ProviderDatabaseDependencies> = {
  getUserDataPath: () => {
    throw new Error('Provider database requires getUserDataPath to be supplied.')
  },
  openDatabase: (path) => new Database(path)
}

class ProviderDatabase {
  private readonly dependencies: Required<ProviderDatabaseDependencies>
  private sqlite: SqliteDatabase | undefined

  constructor(dependencies: ProviderDatabaseDependencies = {}) {
    this.dependencies = { ...defaultDependencies, ...dependencies }
  }

  get connection(): Database.Database {
    if (!this.sqlite) throw new Error('Provider database is not initialized.')
    return this.sqlite.connection
  }

  async initialize(): Promise<void> {
    if (this.sqlite) return

    const userDataPath = this.dependencies.getUserDataPath()
    const isMemory = userDataPath === ':memory:'
    const sqlite = await SqliteDatabase.open({
      path: isMemory ? ':memory:' : join(userDataPath, 'providers.db'),
      migrations: providerMigrations,
      migrationTable: 'provider_schema_migrations',
      label: 'Provider',
      open: this.dependencies.openDatabase
    })
    try {
      sqlite.transaction(() => {
        sqlite.connection
          .prepare(
            `INSERT OR IGNORE INTO providers (id, kind, base_url, enabled)
             VALUES ('ollama', 'builtin', 'http://localhost:11434', 0)`
          )
          .run()
        sqlite.connection
          .prepare(
            `INSERT OR IGNORE INTO provider_library_state (id, selected_model_id, selected_provider_id)
             VALUES (1, NULL, NULL)`
          )
          .run()
      })
      if (!isMemory) {
        await rm(join(userDataPath, 'providers.json'), { force: true })
      }
      this.sqlite = sqlite
    } catch (error) {
      sqlite.close()
      throw error
    }
  }

  transaction<T>(operation: () => T): T {
    if (!this.sqlite) throw new Error('Provider database is not initialized.')
    return this.sqlite.transaction(operation)
  }

  close(): void {
    this.sqlite?.close()
    this.sqlite = undefined
  }
}

export type { ProviderDatabaseDependencies }
export { ProviderDatabase }
