import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { McpTool, McpToolSource } from '@mico/coding-agent/knowledge'
import { JsonDocument } from '@main/data/atomic-json'
import type { CatalogStore } from '@main/data/catalog'
import type { SecretResolver } from '@main/security/secret-vault'
import type { SecretConsumer } from '@shared/ipc/schemas/secrets'
import {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_SERVERS,
  type McpDiscovery,
  McpDiscoverySchema,
  type McpMarketplaceRequest,
  type McpMarketplaceResponse,
  type McpSavedServer,
  type McpServer,
  McpServerSchema,
  McpServersSchema
} from '@shared/ipc/schemas/mcp'
import {
  type Catalog,
  MAX_STORAGE_BYTES,
  type McpServerStorage,
  type SavedServerEntry,
  resolveServerSecrets,
  serverReferencesSecret,
  serverTargetKey,
  storageSchema,
  summarizeInputSchema,
  syncEntryToCatalogStore
} from './catalog'
import { McpFailure, clampMcpTimeoutMs, withConnection, type McpProtocolMode } from './connection'
import { McpMarketplaceService, type McpMarketplaceServiceOptions } from './marketplace'
import { McpConnectionPool } from './pool'
import {
  DEFAULT_CATALOG_TTL_MS,
  buildServerSnapshotTools,
  computeMcpToolSchemaDigest,
  readCatalog
} from './revalidation'

type DiscoveryAttempt = { target: string; catalog?: Catalog; protocolMode?: McpProtocolMode }

type McpServersOptions = {
  readonly catalogTtlMs?: number
  readonly getCatalogTtlMs?: () => number
  readonly defaultTimeoutMs?: number
  readonly getDefaultTimeoutMs?: () => number
  readonly now?: () => number
  readonly catalogStore?: CatalogStore
  readonly secretResolver?: SecretResolver
  readonly marketplace?: McpMarketplaceServiceOptions
}

/** Discovery is explicit. Loading settings and preparing turns only read local metadata. */
class McpServers implements McpToolSource {
  readonly #path: string
  readonly #shutdown = new AbortController()
  readonly #tested = new Map<string, DiscoveryAttempt>()
  readonly #pool: McpConnectionPool
  readonly #protocolModes = new Map<string, McpProtocolMode>()
  readonly #catalogTtlMs: number
  readonly #getCatalogTtlMs?: () => number
  readonly #defaultTimeoutMs: number
  readonly #getDefaultTimeoutMs?: () => number
  readonly #now: () => number
  readonly #catalogStore: CatalogStore | undefined
  readonly #secretResolver: SecretResolver | undefined
  readonly #marketplace: McpMarketplaceService
  #document?: JsonDocument<McpServerStorage>

  constructor(userDataPath: string, options: McpServersOptions = {}) {
    this.#path = join(userDataPath, 'mcp-servers.json')
    this.#catalogTtlMs = Math.max(0, Math.trunc(options.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS))
    this.#getCatalogTtlMs = options.getCatalogTtlMs
    this.#defaultTimeoutMs = clampMcpTimeoutMs(options.defaultTimeoutMs ?? DEFAULT_MCP_TIMEOUT_MS)
    this.#getDefaultTimeoutMs = options.getDefaultTimeoutMs
    this.#now = options.now ?? Date.now
    this.#catalogStore = options.catalogStore
    this.#secretResolver = options.secretResolver
    this.#marketplace = new McpMarketplaceService(options.marketplace)
    this.#pool = new McpConnectionPool({
      shutdownSignal: this.#shutdown.signal,
      resolveProtocolMode: (serverId, revision, savedMode) =>
        this.#resolveProtocolMode(serverId, revision, savedMode),
      recordProtocolMode: (serverId, revision, mode) =>
        this.#recordProtocolMode(serverId, revision, mode),
      resolveServerSecrets: (server) => resolveServerSecrets(server, this.#secretResolver)
    })
  }

  #effectiveCatalogTtlMs(): number {
    const raw = this.#getCatalogTtlMs?.() ?? this.#catalogTtlMs
    return Math.max(0, Math.trunc(raw))
  }

  #effectiveDefaultTimeoutMs(): number {
    return clampMcpTimeoutMs(this.#getDefaultTimeoutMs?.() ?? this.#defaultTimeoutMs)
  }

  getSecretConsumers(secretId: string): SecretConsumer[] {
    if (!this.#document) return []
    const consumers: SecretConsumer[] = []
    for (const { server } of this.#document.value.entries) {
      if (serverReferencesSecret(server, secretId)) {
        consumers.push({ kind: 'mcp', id: server.id, name: server.name })
      }
    }
    return consumers
  }

  invalidateSecret(secretId: string): void {
    if (!this.#document) return
    for (const { server } of this.#document.value.entries) {
      if (serverReferencesSecret(server, secretId)) {
        void this.#pool.evict(server.id)
      }
    }
  }

  #protocolKey(serverId: string, revision: string): string {
    return `${serverId}:${revision}`
  }

  #resolveProtocolMode(
    serverId: string,
    revision: string,
    savedMode?: McpProtocolMode
  ): McpProtocolMode | undefined {
    const cached = this.#protocolModes.get(this.#protocolKey(serverId, revision))
    if (cached) return cached
    if (savedMode) {
      this.#protocolModes.set(this.#protocolKey(serverId, revision), savedMode)
      return savedMode
    }
    const stored = this.#catalogStore?.getServerProtocolMode(serverId, revision)
    if (stored) {
      this.#protocolModes.set(this.#protocolKey(serverId, revision), stored)
      return stored
    }
    return undefined
  }

  #recordProtocolMode(serverId: string, revision: string, mode: McpProtocolMode | undefined): void {
    if (!mode) return
    const key = this.#protocolKey(serverId, revision)
    if (this.#protocolModes.get(key) === mode) return
    this.#protocolModes.set(key, mode)
    this.#catalogStore?.setServerProtocolMode(serverId, revision, mode, this.#now())
  }

  #syncEntryToCatalogStore(entry: SavedServerEntry): void {
    if (!this.#catalogStore) return
    const protocolMode = this.#resolveProtocolMode(
      entry.server.id,
      entry.revision,
      entry.protocolMode
    )
    syncEntryToCatalogStore(this.#catalogStore, entry, protocolMode, this.#now())
  }

  async initialize(): Promise<void> {
    let value: McpServerStorage = { version: 1, entries: [] }
    try {
      if ((await stat(this.#path)).size > MAX_STORAGE_BYTES) throw new Error('File too large.')
      value = storageSchema.parse(JSON.parse(await readFile(this.#path, 'utf8')))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return // Fail closed without preventing the rest of the workspace from opening.
    }
    this.#document = new JsonDocument(this.#path, value, { mode: 0o600 })
    const existingById = this.#catalogStore
      ? new Map(this.#catalogStore.listMcpServers().map((server) => [server.serverId, server]))
      : undefined
    for (const entry of value.entries) {
      if (entry.protocolMode) {
        this.#protocolModes.set(
          this.#protocolKey(entry.server.id, entry.revision),
          entry.protocolMode
        )
      }
      const effectiveMode = this.#resolveProtocolMode(
        entry.server.id,
        entry.revision,
        entry.protocolMode
      )
      const stored = existingById?.get(entry.server.id)
      if (
        stored &&
        stored.revision === entry.revision &&
        stored.protocolMode === effectiveMode &&
        stored.enabled === entry.server.enabled &&
        stored.name === entry.server.name
      ) {
        continue
      }
      this.#syncEntryToCatalogStore(entry)
    }
  }

  get #store(): JsonDocument<McpServerStorage> {
    if (!this.#document)
      throw new McpFailure(
        'Cannot open MCP settings. Check mcp-servers.json in the application data folder.'
      )
    if (this.#shutdown.signal.aborted)
      throw new McpFailure('MCP settings are unavailable. Reopen the application.')
    return this.#document
  }

  list(): McpSavedServer[] {
    return McpServersSchema.parse(
      this.#store.value.entries.map(({ server, catalog, revision, protocolMode: savedMode }) => {
        const pooled = this.#pool.getConnectionStatus(server.id, revision)
        const protocolMode =
          pooled.protocolMode ?? this.#resolveProtocolMode(server.id, revision, savedMode)
        const discovery: McpDiscovery = {
          ...catalog,
          tools: catalog.tools.map((tool) => {
            const summary = tool.inputSummary ?? summarizeInputSchema(tool.inputSchema)
            return summary ? { ...tool, inputSummary: summary } : tool
          })
        }
        const savedServer: McpSavedServer = {
          ...server,
          discovery,
          connectionStatus: pooled.status
        }
        if (protocolMode !== undefined) savedServer.protocolMode = protocolMode
        return savedServer
      })
    )
  }

  marketplace(request?: McpMarketplaceRequest): Promise<McpMarketplaceResponse> {
    return this.#marketplace.fetch(request)
  }

  async disconnect(serverId: string): Promise<McpSavedServer[]> {
    await this.#pool.evict(serverId)
    return this.list()
  }

  async discover(input: McpServer, signal?: AbortSignal): Promise<McpDiscovery> {
    const server = McpServerSchema.parse(input)
    const test: DiscoveryAttempt = { target: serverTargetKey(server) }
    if (this.#tested.size >= MAX_MCP_SERVERS) this.#tested.delete(this.#tested.keys().next().value!)
    this.#tested.set(server.id, test)
    const combined = signal
      ? AbortSignal.any([signal, this.#shutdown.signal])
      : this.#shutdown.signal
    let negotiatedMode: McpProtocolMode | undefined
    const resolvedSecrets = resolveServerSecrets(server, this.#secretResolver)
    const catalog = await withConnection(
      server,
      combined,
      async (connection, opSignal) => {
        const result = await readCatalog(connection, opSignal)
        negotiatedMode = connection.protocolMode
        return result
      },
      {
        timeoutMs: server.timeoutMs ?? this.#effectiveDefaultTimeoutMs(),
        extraHeaders: resolvedSecrets.extraHeaders,
        extraEnv: resolvedSecrets.extraEnv,
        secretValues: resolvedSecrets.secretValues
      }
    )
    if (combined.aborted || this.#tested.get(server.id) !== test)
      throw new McpFailure('MCP discovery was cancelled. Test the server again.')
    test.catalog = catalog
    if (negotiatedMode) test.protocolMode = negotiatedMode
    return McpDiscoverySchema.parse(catalog)
  }

  async save(input: McpServer): Promise<McpSavedServer[]> {
    const server = McpServerSchema.parse(input)
    const tested = this.#tested.get(server.id)
    let savedEntry: SavedServerEntry | undefined
    await this.#store.update(({ entries, version }) => {
      const previous = entries.find((entry) => entry.server.id === server.id)
      const catalog =
        tested?.target === serverTargetKey(server) && tested.catalog?.catalogId === server.catalogId
          ? tested.catalog
          : previous &&
              serverTargetKey(previous.server) === serverTargetKey(server) &&
              previous.catalog.catalogId === server.catalogId
            ? previous.catalog
            : undefined
      if (
        !catalog ||
        !server.allowedTools.every((name) => catalog.tools.some((tool) => tool.name === name))
      )
        throw new McpFailure(
          'Test this MCP server and select tools from its current catalog before saving.'
        )
      if (server.enabled && !server.allowedTools.length)
        throw new McpFailure('Select at least one MCP tool before enabling this server.')
      const protocolMode =
        tested?.target === serverTargetKey(server) && tested.catalog?.catalogId === server.catalogId
          ? tested.protocolMode
          : previous && serverTargetKey(previous.server) === serverTargetKey(server)
            ? previous.protocolMode
            : undefined
      const entry: SavedServerEntry = { server, catalog, revision: randomUUID() }
      if (protocolMode !== undefined) entry.protocolMode = protocolMode
      if (previous) entries[entries.indexOf(previous)] = entry
      else entries.push(entry)
      const result = storageSchema.safeParse({ version, entries })
      if (!result.success || Buffer.byteLength(JSON.stringify(result.data)) > MAX_STORAGE_BYTES)
        throw new McpFailure(
          `MCP settings support up to ${MAX_MCP_SERVERS} servers, ${MAX_MCP_ALLOWED_TOOLS} selected tools and ${Math.round(MAX_STORAGE_BYTES / (1024 * 1024))} MiB. Remove a server or deselect tools.`
        )
      savedEntry = entry
      return result.data
    })
    if (savedEntry) {
      if (savedEntry.protocolMode) {
        this.#protocolModes.set(
          this.#protocolKey(savedEntry.server.id, savedEntry.revision),
          savedEntry.protocolMode
        )
      }
      this.#syncEntryToCatalogStore(savedEntry)
    }
    void this.#pool.evict(server.id)
    if (this.#tested.get(server.id) === tested) this.#tested.delete(server.id)
    return this.list()
  }

  async remove(id: string): Promise<McpSavedServer[]> {
    this.#tested.delete(id)
    await this.#store.update((current) => ({
      ...current,
      entries: current.entries.filter((entry) => entry.server.id !== id)
    }))
    for (const key of this.#protocolModes.keys()) {
      if (key.startsWith(`${id}:`)) this.#protocolModes.delete(key)
    }
    this.#catalogStore?.removeMcpServer(id, this.#now())
    void this.#pool.evict(id)
    return this.list()
  }

  snapshot(): McpTool[] {
    if (!this.#document || this.#shutdown.signal.aborted) return []
    const defaultTimeoutMs = this.#effectiveDefaultTimeoutMs()
    return this.#store.value.entries.flatMap((entry) =>
      buildServerSnapshotTools({
        entry,
        pool: this.#pool,
        defaultTimeoutMs,
        getCatalogTtlMs: () => this.#effectiveCatalogTtlMs(),
        now: this.#now,
        assertCurrent: () => {
          if (
            !this.#store.value.entries.some(
              (candidate) =>
                candidate.server.id === entry.server.id && candidate.revision === entry.revision
            )
          ) {
            throw new McpFailure('MCP settings changed. Review the server and start a new turn.')
          }
        }
      }).map((tool) => ({
        ...tool,
        schemaDigest: computeMcpToolSchemaDigest(tool)
      }))
    )
  }

  async close(): Promise<void> {
    this.#shutdown.abort()
    this.#tested.clear()
    await this.#pool.closeAll()
  }
}

export { DEFAULT_CATALOG_TTL_MS, McpServers }
export type { McpServersOptions }
