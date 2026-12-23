import { join } from 'node:path'

import Database from 'better-sqlite3'
import { app } from 'electron'

import { SqliteDatabase } from '../sqlite-database'
import { catalogMigrations } from './migrations'

type CatalogDatabaseDependencies = {
  getUserDataPath?: () => string
  openDatabase?: (path: string) => Database.Database
}

const defaultDependencies: Required<CatalogDatabaseDependencies> = {
  getUserDataPath: () => app.getPath('userData'),
  openDatabase: (path) => new Database(path)
}

/**
 * Dedicated SQLite MVCC + FTS5 catalog database (`catalog.db`) for high-scale
 * skills and MCP tool discovery. Supports `:memory:` for fast isolated tests.
 */
class CatalogDatabase {
  private readonly dependencies: Required<CatalogDatabaseDependencies>
  private sqlite: SqliteDatabase | undefined

  constructor(dependencies: CatalogDatabaseDependencies = {}) {
    this.dependencies = { ...defaultDependencies, ...dependencies }
  }

  get connection(): Database.Database {
    if (!this.sqlite) throw new Error('Catalog database is not initialized.')
    return this.sqlite.connection
  }

  async initialize(): Promise<void> {
    if (this.sqlite) return

    const userDataPath = this.dependencies.getUserDataPath()
    this.sqlite = await SqliteDatabase.open({
      path: userDataPath === ':memory:' ? ':memory:' : join(userDataPath, 'catalog.db'),
      migrations: catalogMigrations,
      migrationTable: 'catalog_schema_migrations',
      label: 'Catalog',
      extraPragmas: ['busy_timeout = 5000', 'mmap_size = 0'],
      open: this.dependencies.openDatabase
    })
  }

  transaction<T>(operation: () => T): T {
    if (!this.sqlite) throw new Error('Catalog database is not initialized.')
    return this.sqlite.transaction(operation)
  }

  close(): void {
    this.sqlite?.close()
    this.sqlite = undefined
  }
}

export { CatalogDatabase }
export type { CatalogDatabaseDependencies }
