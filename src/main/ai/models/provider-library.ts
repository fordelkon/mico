import type { ProviderDatabase } from '@main/data/providers/database'
import { ENCRYPTED_PREFIX, type SecretCodec } from '@main/security/secret-vault'
import {
  type ModelEntry,
  type ProviderLibrary,
  toCustomProviderConfiguration
} from '@shared/data/schemas/provider'
import type { AddModelRequest, SyncModelsRequest } from '@shared/ipc/schemas/providers'
import type { SecretConsumer } from '@shared/ipc/schemas/secrets'
import type Database from 'better-sqlite3'

import {
  buildDiscoveredParameters,
  type EnabledModelRow,
  type FastModelCandidateRow,
  type ProviderLibraryStateRow,
  type ProviderModelRow,
  type ProviderRow,
  type ProviderSecretRow,
  parseCapabilities,
  parseParameters,
  parseSecretHeaders,
  sanitizeSelection,
  serializeOptionalJson,
  sortModels,
  sortProviders,
  toConfiguration,
  toCustomProvider,
  toCustomProviderValues,
  toModelEntry,
  toProviderValues
} from './provider-library-codec'

const PROVIDER_COLUMNS = `
  id, kind, api_format, api_key, api_key_secret_id, base_url,
  enabled, enabled_order, headers, secret_headers, icon, max_tokens, name
`

const MODEL_COLUMNS = `
  id, provider_id, model_id, display_name, parameters, capabilities,
  pricing, enabled, manual, discovery_order, enabled_order
`

const INSERT_PROVIDER_SQL = `
  INSERT INTO providers (
    id, kind, api_format, api_key, api_key_secret_id, base_url,
    enabled, enabled_order, headers, secret_headers, icon, max_tokens, name
  ) VALUES (
    @id, @kind, @api_format, @api_key, @api_key_secret_id, @base_url,
    @enabled, @enabled_order, @headers, @secret_headers, @icon, @max_tokens, @name
  )
`

const INSERT_MODEL_SQL = `
  INSERT INTO provider_models (
    id, provider_id, model_id, display_name, parameters, capabilities,
    pricing, enabled, manual, discovery_order, enabled_order
  ) VALUES (
    @id, @provider_id, @model_id, @display_name, @parameters, @capabilities,
    @pricing, @enabled, @manual, @discovery_order, @enabled_order
  )
`

const ENABLED_MODEL_SELECT_SQL = `
  SELECT
    m.id AS model_entry_id,
    m.model_id AS model_id,
    m.parameters AS model_parameters,
    m.capabilities AS model_capabilities,
    p.id, p.kind, p.api_format, p.api_key, p.api_key_secret_id, p.base_url,
    p.enabled, p.enabled_order, p.headers, p.secret_headers, p.icon, p.max_tokens, p.name
  FROM provider_models m
  INNER JOIN providers p ON m.provider_id = p.id
`

const ENABLED_FAST_MODEL_CANDIDATES_SQL = `
  SELECT
    m.id AS model_entry_id,
    m.model_id AS model_id,
    p.id AS provider_id,
    p.kind AS provider_kind,
    p.api_format AS provider_api_format,
    p.base_url AS provider_base_url
  FROM provider_models m
  INNER JOIN providers p ON m.provider_id = p.id
  WHERE m.enabled = 1 AND p.enabled = 1
  ORDER BY COALESCE(m.enabled_order, 2147483647) ASC, m.discovery_order ASC, m.id ASC
`

type FastModelCandidate = {
  modelEntryId: string
  modelId: string
  providerId: string
  protocol: string | null
  baseUrl: string
}

function readState(connection: Database.Database): ProviderLibraryStateRow | undefined {
  return connection
    .prepare<[], ProviderLibraryStateRow>(
      'SELECT id, selected_model_id, selected_provider_id FROM provider_library_state WHERE id = 1'
    )
    .get()
}

function encryptStoredApiKeys(database: ProviderDatabase, codec?: SecretCodec): void {
  if (!codec?.isEncryptionAvailable()) return
  const rows = database.connection
    .prepare<[], { id: string; api_key: string | null }>(
      'SELECT id, api_key FROM providers WHERE api_key IS NOT NULL'
    )
    .all()
  const needsUpdate = rows.filter((row) => row.api_key && !row.api_key.startsWith(ENCRYPTED_PREFIX))
  if (needsUpdate.length === 0) return
  const updateApiKey = database.connection.prepare<[string, string]>(
    'UPDATE providers SET api_key = ? WHERE id = ?'
  )
  database.transaction(() => {
    for (const row of needsUpdate) {
      if (!row.api_key) continue
      updateApiKey.run(codec.encrypt(row.api_key), row.id)
    }
  })
}

function readLibrary(connection: Database.Database, codec?: SecretCodec): ProviderLibrary {
  const state = readState(connection)
  const providerRows = connection
    .prepare<[], ProviderRow>(`SELECT ${PROVIDER_COLUMNS} FROM providers`)
    .all()
  const modelRows = connection
    .prepare<[], ProviderModelRow>(`SELECT ${MODEL_COLUMNS} FROM provider_models`)
    .all()
  return {
    configurations: providerRows
      .filter(({ kind }) => kind === 'builtin')
      .map((row) => toConfiguration(row, codec)),
    customProviders: providerRows
      .filter(({ kind }) => kind === 'custom')
      .map((row) => toCustomProvider(row, codec)),
    enabledProviderIds: sortProviders(providerRows)
      .filter(({ enabled }) => enabled !== 0)
      .map(({ id }) => id),
    models: sortModels(modelRows).map(toModelEntry),
    selectedModelId: state?.selected_model_id ?? null,
    selectedProviderId: state?.selected_provider_id ?? null
  }
}

function replaceLibrary(
  database: ProviderDatabase,
  library: ProviderLibrary,
  codec?: SecretCodec
): void {
  // A removal draft may still reference the provider or model it just removed.
  const selectedProviderId = sanitizeSelection(library.selectedProviderId, [
    ...library.configurations.map(({ provider }) => provider),
    ...library.customProviders.map(({ id }) => id)
  ])
  const selectedModelId = sanitizeSelection(
    library.selectedModelId,
    library.models.map(({ id }) => id)
  )
  const enabledProviderOrders = new Map(
    library.enabledProviderIds.map((providerId, index) => [providerId, index])
  )
  let nextEnabledOrder = 0
  const connection = database.connection
  const clearModels = connection.prepare('DELETE FROM provider_models')
  const clearProviders = connection.prepare('DELETE FROM providers')
  const insertProvider = connection.prepare<ProviderRow>(INSERT_PROVIDER_SQL)
  const insertModel = connection.prepare<ProviderModelRow>(INSERT_MODEL_SQL)
  const updateState = connection.prepare<[string | null, string | null]>(
    'UPDATE provider_library_state SET selected_model_id = ?, selected_provider_id = ? WHERE id = 1'
  )

  database.transaction(() => {
    clearModels.run()
    clearProviders.run()

    for (const configuration of library.configurations) {
      insertProvider.run(
        toProviderValues(
          configuration,
          enabledProviderOrders.get(configuration.provider) ?? null,
          codec
        )
      )
    }
    for (const provider of library.customProviders) {
      insertProvider.run(
        toCustomProviderValues(provider, enabledProviderOrders.get(provider.id) ?? null, codec)
      )
    }
    for (const [discoveryOrder, model] of library.models.entries()) {
      insertModel.run({
        id: model.id,
        provider_id: model.provider,
        model_id: model.modelId,
        display_name: model.displayName,
        parameters: serializeOptionalJson(model.parameters),
        capabilities: serializeOptionalJson(model.capabilities),
        pricing: serializeOptionalJson(model.pricing),
        enabled: model.enabled ? 1 : 0,
        manual: model.manual ? 1 : 0,
        discovery_order: discoveryOrder,
        enabled_order: model.enabled ? nextEnabledOrder++ : null
      })
    }

    updateState.run(selectedModelId, selectedProviderId)
  })
}

function syncProviderModels(
  database: ProviderDatabase,
  { models, provider }: SyncModelsRequest,
  createId: () => string
): void {
  const connection = database.connection
  const selectExisting = connection.prepare<[string], ProviderModelRow>(
    `SELECT ${MODEL_COLUMNS} FROM provider_models WHERE provider_id = ?`
  )
  const deleteModel = connection.prepare<[string]>('DELETE FROM provider_models WHERE id = ?')
  const clearSelectedModel = connection.prepare(
    'UPDATE provider_library_state SET selected_model_id = NULL WHERE id = 1'
  )
  const updateModel = connection.prepare<[string, number, string]>(
    'UPDATE provider_models SET display_name = ?, discovery_order = ? WHERE id = ?'
  )
  const insertModel = connection.prepare<ProviderModelRow>(INSERT_MODEL_SQL)

  database.transaction(() => {
    const existingModels = selectExisting.all(provider)
    const existingByModelId = new Map(existingModels.map((model) => [model.model_id, model]))
    const fetchedModelIds = new Set(models.map(({ modelId }) => modelId))
    const selectedId = readState(connection)?.selected_model_id

    for (const model of existingModels) {
      if (fetchedModelIds.has(model.model_id) || model.manual !== 0) continue
      deleteModel.run(model.id)
      if (model.id === selectedId) clearSelectedModel.run()
    }
    for (const [discoveryOrder, model] of models.entries()) {
      const existing = existingByModelId.get(model.modelId)
      if (existing) {
        updateModel.run(
          existing.display_name === existing.model_id ? model.displayName : existing.display_name,
          discoveryOrder,
          existing.id
        )
      } else {
        const discoveredParameters = buildDiscoveredParameters(model)
        insertModel.run({
          id: createId(),
          provider_id: provider,
          model_id: model.modelId,
          display_name: model.displayName,
          parameters: serializeOptionalJson(discoveredParameters),
          capabilities: serializeOptionalJson(model.capabilities),
          pricing: serializeOptionalJson(model.pricing),
          enabled: 0,
          manual: 0,
          discovery_order: discoveryOrder,
          enabled_order: null
        })
      }
    }
  })
}

function addProviderModel(
  connection: Database.Database,
  model: AddModelRequest,
  createId: () => string
): ModelEntry {
  const providerRow = connection
    .prepare<[string], { id: string; kind: 'builtin' | 'custom'; api_format: string | null }>(
      'SELECT id, kind, api_format FROM providers WHERE id = ?'
    )
    .get(model.provider)
  const format =
    providerRow?.kind === 'custom' ? providerRow.api_format : (providerRow?.id ?? model.provider)
  if (
    format === 'anthropic-compatible' &&
    model.parameters?.temperature !== undefined &&
    model.parameters.temperature > 1
  ) {
    throw new Error('Anthropic-compatible models require temperature between 0 and 1.')
  }

  const findEntryStatement = connection.prepare<[string, string], ProviderModelRow>(
    `SELECT ${MODEL_COLUMNS} FROM provider_models WHERE provider_id = ? AND model_id = ?`
  )
  const existing = findEntryStatement.get(model.provider, model.modelId)
  if (existing) return toModelEntry(existing)

  connection.prepare<ProviderModelRow>(INSERT_MODEL_SQL).run({
    id: createId(),
    provider_id: model.provider,
    model_id: model.modelId,
    display_name: model.displayName ?? model.modelId,
    parameters: serializeOptionalJson(model.parameters),
    capabilities: serializeOptionalJson(model.capabilities),
    pricing: serializeOptionalJson(model.pricing),
    enabled: 0,
    manual: 1,
    // New manual entries lead the inactive list, making the next activation easy to find.
    discovery_order: getFirstDiscoveryOrder(connection, model.provider),
    enabled_order: null
  })
  const saved = findEntryStatement.get(model.provider, model.modelId)
  if (!saved) throw new Error('Provider model was not saved.')
  return toModelEntry(saved)
}

/** Resolve the global selection or a specific entry in a single query, applying both enablement checks. */
function findEnabledModel(
  connection: Database.Database,
  modelEntryId: string | null,
  codec?: SecretCodec
) {
  const row =
    modelEntryId === null
      ? connection
          .prepare<[], EnabledModelRow>(
            `${ENABLED_MODEL_SELECT_SQL}
             INNER JOIN provider_library_state s ON s.selected_model_id = m.id
             WHERE s.id = 1 AND m.enabled = 1 AND p.enabled = 1`
          )
          .get()
      : connection
          .prepare<[string], EnabledModelRow>(
            `${ENABLED_MODEL_SELECT_SQL}
             WHERE m.id = ? AND m.enabled = 1 AND p.enabled = 1`
          )
          .get(modelEntryId)
  if (!row) return null
  return {
    modelEntryId: row.model_entry_id,
    modelId: row.model_id,
    parameters: parseParameters(row.model_parameters),
    capabilities: parseCapabilities(row.model_capabilities),
    providerDisplayName: row.name ?? row.id,
    configuration:
      row.kind === 'builtin'
        ? toConfiguration(row, codec)
        : toCustomProviderConfiguration(toCustomProvider(row, codec))
  }
}

function listEnabledFastModelCandidates(connection: Database.Database): FastModelCandidate[] {
  return connection
    .prepare<[], FastModelCandidateRow>(ENABLED_FAST_MODEL_CANDIDATES_SQL)
    .all()
    .map((row) => ({
      modelEntryId: row.model_entry_id,
      modelId: row.model_id,
      providerId: row.provider_id,
      protocol: row.provider_kind === 'builtin' ? row.provider_id : row.provider_api_format,
      baseUrl: row.provider_base_url
    }))
}

function listProviderSecretConsumers(
  connection: Database.Database,
  secretId: string
): SecretConsumer[] {
  const rows = connection
    .prepare<[], ProviderSecretRow>(
      'SELECT id, name, api_key_secret_id, secret_headers FROM providers'
    )
    .all()
  const consumers: SecretConsumer[] = []
  for (const row of rows) {
    const secretHeaders = parseSecretHeaders(row.secret_headers)
    const referencesSecret =
      row.api_key_secret_id === secretId || secretHeaders.some((item) => item.secretId === secretId)
    if (!referencesSecret) continue
    consumers.push({
      kind: 'provider',
      id: row.id,
      name: row.name ?? (row.id === 'ollama' ? 'Ollama' : row.id)
    })
  }
  return consumers
}

function getFirstDiscoveryOrder(connection: Database.Database, providerId: string): number {
  const row = connection
    .prepare<[string], { min_order: number | null }>(
      'SELECT MIN(discovery_order) AS min_order FROM provider_models WHERE provider_id = ?'
    )
    .get(providerId)
  return Math.min(0, row?.min_order ?? 0) - 1
}

export type { FastModelCandidate }
export {
  addProviderModel,
  encryptStoredApiKeys,
  findEnabledModel,
  listEnabledFastModelCandidates,
  listProviderSecretConsumers,
  readLibrary,
  replaceLibrary,
  syncProviderModels
}
