import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { SqliteDatabase } from '../sqlite-database'
import { ProviderDatabase } from './database'
import { providerMigrations } from './migrations'

const openDatabases: ProviderDatabase[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const db of openDatabases.splice(0)) db.close()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('ProviderDatabase migrations', () => {
  it('user initializes a fresh provider database when opening Mico, then 0007_model_metadata adds nullable capabilities and pricing columns', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-provider-db-fresh-'))
    tempDirs.push(dir)
    const database = new ProviderDatabase({ getUserDataPath: () => dir })
    openDatabases.push(database)

    await database.initialize()

    const applied = database.connection
      .prepare('SELECT id FROM provider_schema_migrations ORDER BY id')
      .pluck()
      .all()
    expect(applied).toContain('0007_model_metadata')

    // SAFETY: PRAGMA table_info returns column metadata rows with name/notnull columns.
    const columns = database.connection.pragma('table_info(provider_models)') as Array<{
      name: string
      notnull: number
    }>
    const byName = new Map(columns.map((col) => [col.name, col]))
    expect(byName.get('capabilities')).toMatchObject({ name: 'capabilities', notnull: 0 })
    expect(byName.get('pricing')).toMatchObject({ name: 'pricing', notnull: 0 })
  })

  it('user upgrades an existing 0006 provider database when starting Mico, then existing models survive with null metadata', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-provider-db-upgrade-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'providers.db')

    const legacy = await SqliteDatabase.open({
      path: dbPath,
      migrations: providerMigrations.slice(0, 6),
      migrationTable: 'provider_schema_migrations',
      label: 'Provider'
    })
    legacy.connection
      .prepare(
        "INSERT INTO providers (id, kind, base_url, enabled) VALUES ('ollama', 'builtin', 'http://localhost:11434', 1)"
      )
      .run()
    legacy.connection
      .prepare(
        "INSERT INTO provider_models (id, provider_id, model_id, display_name, enabled, manual) VALUES ('m1', 'ollama', 'llama3.2', 'Llama 3.2', 1, 1)"
      )
      .run()
    legacy.close()

    const upgraded = new ProviderDatabase({ getUserDataPath: () => dir })
    openDatabases.push(upgraded)
    await upgraded.initialize()

    const row = upgraded.connection
      .prepare('SELECT id, model_id, capabilities, pricing FROM provider_models WHERE id = ?')
      .get('m1')
    expect(row).toEqual({
      id: 'm1',
      model_id: 'llama3.2',
      capabilities: null,
      pricing: null
    })
  })
})
