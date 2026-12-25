import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { McpTool, McpToolSource } from '@mico/coding-agent'
import * as z from 'zod'
import { JsonDocument } from '@main/data/atomic-json'
import type { CatalogStore, StoredMcpServerEntry, StoredMcpToolEntry } from '@main/data/catalog'
import type { SecretResolver } from '@main/security/secret-vault'
import type { SecretConsumer } from '@shared/ipc/schemas/secrets'
import {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_CATALOG_TOOLS,
  MAX_MCP_SERVERS,
  type McpDiscovery,
  McpDiscoverySchema,
  type McpMarketplaceRequest,
  type McpMarketplaceResponse,
  type McpSavedServer,
  type McpServer,
  McpServerSchema,
  McpServersSchema,
  type McpToolInputProperty,
  type McpToolInputSummary,
  McpToolSummarySchema
} from '@shared/ipc/schemas/mcp'
import {
  Connection,
  McpFailure,
  clampMcpTimeoutMs,
  isReconnectablePreCallError,
  normalizeMcpError,
  normalizeMcpToolAnnotations,
  withConnection,
  type McpProtocolMode
} from './connection'
import { McpMarketplaceService, type McpMarketplaceServiceOptions } from './marketplace'
import { parameterHeaders } from './parameter-headers'
import { isMcpInputSchemaDeclarable, McpInputSchema, validArguments } from './tool-input'

interface ResolvedMcpSecrets {
  extraHeaders?: Record<string, string>
  extraEnv?: Record<string, string>
  secretValues: string[]
}

const DEFAULT_CATALOG_TTL_MS = 60_000
const MAX_CATALOG_PAGES = 64
const MAX_CATALOG_BYTES = 2 * 1024 * 1024
const maxStorage = 16 * 1024 * 1024
const MCP_POOL_IDLE_TTL_MS = 5 * 60_000
const MCP_CLOSE_TIMEOUT_MS = 5_000

const catalogToolSchema = McpToolSummarySchema.extend({ inputSchema: McpInputSchema })
const catalogSchema = McpDiscoverySchema.extend({
  tools: z.array(catalogToolSchema).max(MAX_MCP_CATALOG_TOOLS)
}).refine(
  (catalog) => new Set(catalog.tools.map((tool) => tool.name)).size === catalog.tools.length
)
const saved = z
  .object({
    server: McpServerSchema,
    catalog: catalogSchema,
    revision: z.uuid(),
    protocolMode: z.enum(['modern', 'legacy']).optional()
  })
  .refine(
    ({ server, catalog }) =>
      server.catalogId === catalog.catalogId &&
      server.allowedTools.every((name) => catalog.tools.some((tool) => tool.name === name))
  )
const storage = z
  .object({ version: z.literal(1), entries: z.array(saved).max(MAX_MCP_SERVERS) })
  .refine(
    ({ entries }) =>
      new Set(entries.map((entry) => entry.server.id)).size === entries.length &&
      entries.reduce((count, entry) => count + entry.server.allowedTools.length, 0) <=
        MAX_MCP_ALLOWED_TOOLS
  )

type Catalog = z.output<typeof catalogSchema>
type CatalogTool = Catalog['tools'][number]
type DiscoveryAttempt = { target: string; catalog?: Catalog; protocolMode?: McpProtocolMode }
type Storage = z.output<typeof storage>
type PooledSession = {
  revision: string
  target: string
  connection: Connection
  controller: AbortController
  idleTimer?: NodeJS.Timeout
  queue: Promise<void>
  lastCatalogVerifiedAt?: number
  verifiedCatalogId?: string
  verifiedServerName?: string
  verifiedServerVersion?: string
}

type MutableStoredMcpServerEntry = {
  serverId: string
  name: string
  transport: 'http' | 'stdio'
  target: string
  enabled: boolean
  catalogId?: string
  revision: string
  serverInfoName: string
  serverInfoVersion: string
  protocolMode?: McpProtocolMode
  timeoutMs?: number
}

type MutableStoredMcpToolEntry = {
  serverId: string
  toolName: string
  serverName: string
  namespace: string
  title?: string
  description: string
  paramNames: readonly string[]
  inputSchema: JsonObject
  schemaBytes: number
  annotations: ReturnType<typeof normalizeMcpToolAnnotations>
  timeoutMs?: number
  protocolMode?: McpProtocolMode
  allowed: boolean
}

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

function waitForQueue(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new McpFailure('MCP operation cancelled.'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new McpFailure('MCP operation cancelled.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void previous.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

function target(server: McpServer): string {
  if (server.transport === 'http') {
    const plainEntries = server.headers
      ? Object.entries(server.headers)
          .map(([name, value]): [string, string] => [name.toLowerCase(), value])
          .sort(([a], [b]) => a.localeCompare(b))
      : []
    const secretEntries = server.secretHeaders?.length
      ? server.secretHeaders
          .map((item): [string, string, string] => [
            item.name.toLowerCase(),
            item.secretId,
            item.prefix
          ])
          .sort(([a], [b]) => a.localeCompare(b))
      : []
    const parts: string[] = [server.url]
    if (secretEntries.length > 0) parts.push(`headers:${JSON.stringify(secretEntries)}`)
    if (plainEntries.length > 0) parts.push(`plain:${JSON.stringify(plainEntries)}`)
    return parts.join('|')
  }
  const plainEnvEntries = server.env
    ? Object.entries(server.env).sort(([a], [b]) => a.localeCompare(b))
    : []
  const secretEnvEntries = server.secretEnv?.length
    ? server.secretEnv
        .map((item): [string, string] => [item.envVar, item.secretId])
        .sort(([a], [b]) => a.localeCompare(b))
    : []
  const parts: string[] = [server.command, ...server.args]
  if (secretEnvEntries.length > 0) parts.push(JSON.stringify(secretEnvEntries))
  if (plainEnvEntries.length > 0) parts.push(`plain:${JSON.stringify(plainEnvEntries)}`)
  return JSON.stringify(parts)
}

function displayTarget(server: McpServer): string {
  if (server.transport === 'http') return server.url
  return server.args.length > 0 ? `${server.command} ${server.args.join(' ')}` : server.command
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== undefined && value !== null && !Array.isArray(value) && Object(value) === value
}

const schemaString = z.string()

function formatSchemaPropertyType(schema: JsonObject): string {
  const rawType = schema.type
  const parsedScalar = schemaString.safeParse(rawType)
  if (parsedScalar.success) {
    if (parsedScalar.data === 'array' && isJsonObject(schema.items)) {
      const itemType = schemaString.safeParse(schema.items.type)
      if (itemType.success) return `${itemType.data}[]`.slice(0, 64)
    }
    return parsedScalar.data.slice(0, 64)
  }
  if (Array.isArray(rawType)) {
    const names = rawType
      .map((entry) => schemaString.safeParse(entry).data)
      .filter((entry): entry is string => Boolean(entry))
    if (names.length > 0) return names.join(' | ').slice(0, 64)
  }
  return 'any'
}

function summarizeInputSchema(inputSchema: JsonObject): McpToolInputSummary | undefined {
  const requiredList: string[] = []
  const requiredSet = new Set<string>()
  if (Array.isArray(inputSchema.required)) {
    for (const item of inputSchema.required) {
      const parsed = schemaString.safeParse(item)
      if (!parsed.success) continue
      const key = parsed.data.trim()
      if (key.length === 0 || key.length > 64 || requiredSet.has(key)) continue
      requiredSet.add(key)
      requiredList.push(key)
      if (requiredList.length >= 64) break
    }
  }

  const properties: McpToolInputProperty[] = []
  if (isJsonObject(inputSchema.properties)) {
    for (const [name, propValue] of Object.entries(inputSchema.properties)) {
      if (properties.length >= 64) break
      if (name.length === 0 || name.length > 64 || !isJsonObject(propValue)) continue
      const prop: McpToolInputProperty = {
        name,
        type: formatSchemaPropertyType(propValue),
        required: requiredSet.has(name)
      }
      const desc = schemaString.safeParse(propValue.description).data?.trim()
      if (desc) prop.description = desc.slice(0, 512)
      properties.push(prop)
    }
  }

  if (properties.length === 0 && requiredList.length === 0) return undefined
  return { required: requiredList, properties }
}

function extractTopLevelParamNames(inputSchema: JsonObject): string[] {
  return isJsonObject(inputSchema.properties) ? Object.keys(inputSchema.properties) : []
}

function inferToolNamespace(toolName: string, serverName: string): string {
  const dotted = /^([a-z0-9-]+)[./:]/i.exec(toolName)
  if (dotted) return dotted[1].toLowerCase()
  return serverName.trim().toLowerCase().replace(/\s+/g, '-')
}

function canonicalCatalogToolForComparison(tool: CatalogTool): CatalogTool {
  const normalized: CatalogTool = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: normalizeMcpToolAnnotations(tool.annotations, tool.title)
  }
  const title = tool.title?.trim().slice(0, 256)
  if (title) normalized.title = title
  return normalized
}

async function readCatalog(
  connection: Connection,
  operationSignal?: AbortSignal
): Promise<Catalog> {
  const { name, version } = await connection.open(operationSignal)
  connection.clearCatalogDirty()
  const tools: Catalog['tools'] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  let excluded = 0
  do {
    const page = await connection.list(cursor, operationSignal)
    if (page.tools.length + tools.length + excluded > MAX_MCP_CATALOG_TOOLS)
      throw new McpFailure(
        `MCP catalog exceeded ${MAX_MCP_CATALOG_TOOLS} tools. Limit the tools exposed by the server.`
      )
    for (const tool of page.tools) {
      const inputSchema = McpInputSchema.safeParse(tool.inputSchema).data
      if (
        !inputSchema ||
        !isMcpInputSchemaDeclarable(inputSchema) ||
        (connection.mirrorsParameters && !parameterHeaders(inputSchema))
      ) {
        excluded++
        continue
      }
      const annotations = normalizeMcpToolAnnotations(tool.annotations, tool.title)
      const inputSummary = summarizeInputSchema(inputSchema)
      const entry: CatalogTool = {
        name: tool.name,
        description: tool.description ?? '',
        inputSchema,
        annotations
      }
      if (inputSummary) entry.inputSummary = inputSummary
      const title = tool.title?.trim().slice(0, 256)
      if (title) entry.title = title
      tools.push(entry)
    }
    cursor = page.nextCursor
    if (cursor && (cursors.has(cursor) || cursors.size >= MAX_CATALOG_PAGES - 1))
      throw new McpFailure(
        `MCP catalog exceeded ${MAX_CATALOG_PAGES} pages. Limit the tools exposed by the server.`
      )
    if (cursor) cursors.add(cursor)
  } while (cursor)
  const catalog = catalogSchema.parse({ name, version, tools, excluded, catalogId: randomUUID() })
  if (Buffer.byteLength(JSON.stringify(catalog)) > MAX_CATALOG_BYTES)
    throw new McpFailure(
      `MCP catalog exceeded ${Math.round(MAX_CATALOG_BYTES / (1024 * 1024))} MiB. Limit the tools exposed by the server.`
    )
  return catalog
}

/** Discovery is explicit. Loading settings and preparing turns only read local metadata. */
class McpServers implements McpToolSource {
  readonly #path: string
  readonly #shutdown = new AbortController()
  readonly #tested = new Map<string, DiscoveryAttempt>()
  readonly #pool = new Map<string, PooledSession>()
  readonly #protocolModes = new Map<string, McpProtocolMode>()
  readonly #closing = new Set<Promise<void>>()
  readonly #catalogTtlMs: number
  readonly #getCatalogTtlMs?: () => number
  readonly #defaultTimeoutMs: number
  readonly #getDefaultTimeoutMs?: () => number
  readonly #now: () => number
  readonly #catalogStore: CatalogStore | undefined
  readonly #secretResolver: SecretResolver | undefined
  readonly #marketplace: McpMarketplaceService
  #document?: JsonDocument<Storage>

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
  }

  #effectiveCatalogTtlMs(): number {
    const raw = this.#getCatalogTtlMs?.() ?? this.#catalogTtlMs
    return Math.max(0, Math.trunc(raw))
  }

  #effectiveDefaultTimeoutMs(): number {
    return clampMcpTimeoutMs(this.#getDefaultTimeoutMs?.() ?? this.#defaultTimeoutMs)
  }

  #resolveServerSecrets(server: McpServer): ResolvedMcpSecrets {
    const secretValues: string[] = []
    if (server.transport === 'http') {
      const extraHeaders: Record<string, string> = server.headers ? { ...server.headers } : {}
      if (server.secretHeaders?.length) {
        if (!this.#secretResolver) {
          throw new McpFailure(
            `Secrets vault is unavailable for MCP server “${server.name}”. Update credentials in MCP settings.`
          )
        }
        for (const item of server.secretHeaders) {
          const value = this.#secretResolver.resolve(item.secretId)
          if (!value) {
            throw new McpFailure(
              `A secret referenced by MCP server “${server.name}” is missing. Update credentials in MCP settings.`
            )
          }
          secretValues.push(value)
          // Remove any case-insensitive plain duplicate so secret bindings always win on conflict.
          const lower = item.name.toLowerCase()
          for (const existingKey of Object.keys(extraHeaders)) {
            if (existingKey.toLowerCase() === lower) {
              delete extraHeaders[existingKey]
            }
          }
          extraHeaders[item.name] = `${item.prefix}${value}`
        }
      }
      return Object.keys(extraHeaders).length > 0
        ? { extraHeaders, secretValues }
        : { secretValues }
    }
    const extraEnv: Record<string, string> = server.env ? { ...server.env } : {}
    if (server.secretEnv?.length) {
      if (!this.#secretResolver) {
        throw new McpFailure(
          `Secrets vault is unavailable for MCP server “${server.name}”. Update credentials in MCP settings.`
        )
      }
      for (const item of server.secretEnv) {
        const value = this.#secretResolver.resolve(item.secretId)
        if (!value) {
          throw new McpFailure(
            `A secret referenced by MCP server “${server.name}” is missing. Update credentials in MCP settings.`
          )
        }
        secretValues.push(value)
        // Secret bindings always override plain env vars on conflict.
        extraEnv[item.envVar] = value
      }
    }
    return Object.keys(extraEnv).length > 0 ? { extraEnv, secretValues } : { secretValues }
  }

  getSecretConsumers(secretId: string): SecretConsumer[] {
    if (!this.#document) return []
    const consumers: SecretConsumer[] = []
    for (const { server } of this.#document.value.entries) {
      const referenced =
        server.transport === 'http'
          ? (server.secretHeaders?.some((item) => item.secretId === secretId) ?? false)
          : (server.secretEnv?.some((item) => item.secretId === secretId) ?? false)
      if (referenced) {
        consumers.push({ kind: 'mcp', id: server.id, name: server.name })
      }
    }
    return consumers
  }

  invalidateSecret(secretId: string): void {
    if (!this.#document) return
    for (const { server } of this.#document.value.entries) {
      const referenced =
        server.transport === 'http'
          ? (server.secretHeaders?.some((item) => item.secretId === secretId) ?? false)
          : (server.secretEnv?.some((item) => item.secretId === secretId) ?? false)
      if (referenced) {
        void this.#evictPooled(server.id)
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

  #syncEntryToCatalogStore(entry: Storage['entries'][number]): void {
    if (!this.#catalogStore) return
    const allowedSet = new Set(entry.server.allowedTools)
    const protocolMode = this.#resolveProtocolMode(
      entry.server.id,
      entry.revision,
      entry.protocolMode
    )
    const serverRecord: MutableStoredMcpServerEntry = {
      serverId: entry.server.id,
      name: entry.server.name,
      transport: entry.server.transport,
      target: target(entry.server),
      enabled: entry.server.enabled,
      revision: entry.revision,
      serverInfoName: entry.catalog.name,
      serverInfoVersion: entry.catalog.version
    }
    if (entry.server.catalogId !== undefined) serverRecord.catalogId = entry.server.catalogId
    if (protocolMode !== undefined) serverRecord.protocolMode = protocolMode
    if (entry.server.timeoutMs !== undefined) serverRecord.timeoutMs = entry.server.timeoutMs

    const toolRecords: StoredMcpToolEntry[] = entry.catalog.tools.map((tool) => {
      const record: MutableStoredMcpToolEntry = {
        serverId: entry.server.id,
        toolName: tool.name,
        serverName: entry.server.name,
        namespace: inferToolNamespace(tool.name, entry.server.name),
        description: tool.description,
        paramNames: extractTopLevelParamNames(tool.inputSchema),
        inputSchema: tool.inputSchema,
        schemaBytes: Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8'),
        annotations: normalizeMcpToolAnnotations(tool.annotations, tool.title),
        allowed: entry.server.enabled && allowedSet.has(tool.name)
      }
      if (tool.title !== undefined) record.title = tool.title
      if (entry.server.timeoutMs !== undefined) record.timeoutMs = entry.server.timeoutMs
      if (protocolMode !== undefined) record.protocolMode = protocolMode
      return record
    })

    const storedServer: StoredMcpServerEntry = serverRecord
    this.#catalogStore.syncMcpServer(storedServer, toolRecords, this.#now())
  }

  #evictPooled(serverId: string): Promise<void> {
    const entry = this.#pool.get(serverId)
    if (!entry) return Promise.resolve()
    this.#pool.delete(serverId)
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.controller.abort()
    const closing = entry.connection.close().catch(() => undefined)
    this.#closing.add(closing)
    void closing.finally(() => {
      this.#closing.delete(closing)
    })
    return closing
  }

  #touchPooled(serverId: string, entry: PooledSession): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    const timer = setTimeout(() => {
      if (this.#pool.get(serverId) === entry) void this.#evictPooled(serverId)
    }, MCP_POOL_IDLE_TTL_MS)
    timer.unref()
    entry.idleTimer = timer
  }

  async #withPooledConnection<T>(
    server: McpServer,
    revision: string,
    savedProtocolMode: McpProtocolMode | undefined,
    timeoutMs: number,
    callerSignal: AbortSignal,
    assertCurrent: () => void,
    operations: {
      prepare: (
        connection: Connection,
        operationSignal: AbortSignal,
        session: PooledSession
      ) => Promise<void>
      dispatch: (connection: Connection, operationSignal: AbortSignal) => Promise<T>
    }
  ): Promise<T> {
    const serverTarget = target(server)
    const combinedCaller = AbortSignal.any([callerSignal, this.#shutdown.signal])
    const effectiveTimeoutMs = clampMcpTimeoutMs(timeoutMs)
    let retried = false

    while (true) {
      assertCurrent()
      if (combinedCaller.aborted) {
        throw new McpFailure('MCP operation cancelled.')
      }

      let entry = this.#pool.get(server.id)
      if (
        entry &&
        (entry.revision !== revision || entry.target !== serverTarget || entry.connection.isClosed)
      ) {
        void this.#evictPooled(server.id)
        entry = undefined
      }
      if (!entry) {
        const controller = new AbortController()
        const poolSignal = AbortSignal.any([this.#shutdown.signal, controller.signal])
        const initialProtocolMode = this.#resolveProtocolMode(
          server.id,
          revision,
          savedProtocolMode
        )
        const resolvedSecrets = this.#resolveServerSecrets(server)
        const created: PooledSession = {
          revision,
          target: serverTarget,
          connection: new Connection(server, poolSignal, {
            initialProtocolMode,
            extraHeaders: resolvedSecrets.extraHeaders,
            extraEnv: resolvedSecrets.extraEnv,
            secretValues: resolvedSecrets.secretValues,
            onClose: () => {
              if (this.#pool.get(server.id) === created) void this.#evictPooled(server.id)
            }
          }),
          controller,
          queue: Promise.resolve()
        }
        entry = created
        this.#pool.set(server.id, entry)
      }

      const activeEntry = entry
      const previous = activeEntry.queue
      let releaseSelf!: () => void
      const selfDone = new Promise<void>((resolve) => {
        releaseSelf = resolve
      })
      // Chain after `previous` so cancelling a queued caller never lets a later
      // caller race with an operation still holding the single-flight transport.
      activeEntry.queue = previous.then(() => selfDone)

      try {
        await waitForQueue(previous, combinedCaller)
        assertCurrent()
        if (combinedCaller.aborted) {
          throw new McpFailure('MCP operation cancelled.')
        }
        // Re-check pool ownership after waiting: if an earlier error or idle sweep
        // evicted this entry, loop to attach to the current pool slot rather than
        // resurrecting a stale session or racing with a replacement entry.
        if (this.#pool.get(server.id) !== activeEntry || activeEntry.connection.isClosed) {
          continue
        }

        const deadline = AbortSignal.timeout(effectiveTimeoutMs)
        const operationSignal = AbortSignal.any([combinedCaller, deadline])
        const wasWarm = activeEntry.connection.isOpened
        let dispatched = false
        try {
          this.#touchPooled(server.id, activeEntry)
          await operations.prepare(activeEntry.connection, operationSignal, activeEntry)
          this.#recordProtocolMode(server.id, revision, activeEntry.connection.protocolMode)
          assertCurrent()
          dispatched = true
          const result = await operations.dispatch(activeEntry.connection, operationSignal)
          this.#touchPooled(server.id, activeEntry)
          return result
        } catch (error) {
          const cause = error instanceof Error ? error : null
          const normalized = normalizeMcpError(cause, combinedCaller, deadline)
          // Preserve warm sessions across tool-reported application errors; evict on
          // transport, timeout, cancellation, or schema-drift failures.
          if (!normalized.isToolError) {
            if (this.#pool.get(server.id) === activeEntry) void this.#evictPooled(server.id)
          }
          // Allow at most one idempotent reconnect when a warm pooled transport
          // failed before side-effecting `tools/call` was dispatched.
          if (
            wasWarm &&
            !retried &&
            !dispatched &&
            isReconnectablePreCallError(cause, combinedCaller, deadline)
          ) {
            retried = true
            continue
          }
          throw normalized
        }
      } finally {
        releaseSelf()
      }
    }
  }

  async initialize(): Promise<void> {
    let value: Storage = { version: 1, entries: [] }
    try {
      if ((await stat(this.#path)).size > maxStorage) throw new Error('File too large.')
      value = storage.parse(JSON.parse(await readFile(this.#path, 'utf8')))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return // Fail closed without preventing the rest of the workspace from opening.
    }
    this.#document = new JsonDocument(this.#path, value, { mode: 0o600 })
    for (const entry of value.entries) {
      if (entry.protocolMode) {
        this.#protocolModes.set(
          this.#protocolKey(entry.server.id, entry.revision),
          entry.protocolMode
        )
      }
      this.#syncEntryToCatalogStore(entry)
    }
  }

  get #store(): JsonDocument<Storage> {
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
        const pooled = this.#pool.get(server.id)
        const connection = pooled?.revision === revision ? pooled.connection : undefined
        const connectionStatus =
          !connection || connection.isClosed
            ? 'idle'
            : !connection.isOpened
              ? 'opening'
              : connection.catalogDirty
                ? 'changed'
                : 'active'
        const protocolMode =
          connection?.protocolMode ?? this.#resolveProtocolMode(server.id, revision, savedMode)
        const discovery: McpDiscovery = {
          ...catalog,
          tools: catalog.tools.map((tool) => {
            const summary = tool.inputSummary ?? summarizeInputSchema(tool.inputSchema)
            return summary ? { ...tool, inputSummary: summary } : tool
          })
        }
        const savedServer: McpSavedServer = { ...server, discovery, connectionStatus }
        if (protocolMode !== undefined) savedServer.protocolMode = protocolMode
        return savedServer
      })
    )
  }

  marketplace(request?: McpMarketplaceRequest): Promise<McpMarketplaceResponse> {
    return this.#marketplace.fetch(request)
  }

  async disconnect(serverId: string): Promise<McpSavedServer[]> {
    await this.#evictPooled(serverId)
    return this.list()
  }

  async discover(input: McpServer, signal?: AbortSignal): Promise<McpDiscovery> {
    const server = McpServerSchema.parse(input)
    const test: DiscoveryAttempt = { target: target(server) }
    if (this.#tested.size >= MAX_MCP_SERVERS) this.#tested.delete(this.#tested.keys().next().value!)
    this.#tested.set(server.id, test)
    const combined = signal
      ? AbortSignal.any([signal, this.#shutdown.signal])
      : this.#shutdown.signal
    let negotiatedMode: McpProtocolMode | undefined
    const resolvedSecrets = this.#resolveServerSecrets(server)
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
    let savedEntry: Storage['entries'][number] | undefined
    await this.#store.update(({ entries, version }) => {
      const previous = entries.find((entry) => entry.server.id === server.id)
      const catalog =
        tested?.target === target(server) && tested.catalog?.catalogId === server.catalogId
          ? tested.catalog
          : previous &&
              target(previous.server) === target(server) &&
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
        tested?.target === target(server) && tested.catalog?.catalogId === server.catalogId
          ? tested.protocolMode
          : previous && target(previous.server) === target(server)
            ? previous.protocolMode
            : undefined
      const entry: Storage['entries'][number] = { server, catalog, revision: randomUUID() }
      if (protocolMode !== undefined) entry.protocolMode = protocolMode
      if (previous) entries[entries.indexOf(previous)] = entry
      else entries.push(entry)
      const result = storage.safeParse({ version, entries })
      if (!result.success || Buffer.byteLength(JSON.stringify(result.data)) > maxStorage)
        throw new McpFailure(
          `MCP settings support up to ${MAX_MCP_SERVERS} servers, ${MAX_MCP_ALLOWED_TOOLS} selected tools and ${Math.round(maxStorage / (1024 * 1024))} MiB. Remove a server or deselect tools.`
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
    void this.#evictPooled(server.id)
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
    void this.#evictPooled(id)
    return this.list()
  }

  snapshot(): McpTool[] {
    if (!this.#document || this.#shutdown.signal.aborted) return []
    return this.#store.value.entries.flatMap(({ server, catalog, revision, protocolMode }) => {
      if (!server.enabled) return []
      const assertCurrent = (): void => {
        if (
          !this.#store.value.entries.some(
            (entry) => entry.server.id === server.id && entry.revision === revision
          )
        )
          throw new McpFailure('MCP settings changed. Review the server and start a new turn.')
      }
      const effectiveServerTimeout = clampMcpTimeoutMs(
        server.timeoutMs ?? this.#effectiveDefaultTimeoutMs()
      )
      return catalog.tools
        .filter((tool) => server.allowedTools.includes(tool.name))
        .map((tool): McpTool => {
          const normalizedExpected = canonicalCatalogToolForComparison(tool)
          const annotations = normalizeMcpToolAnnotations(tool.annotations, tool.title)
          const isDestructive = annotations.destructiveHint !== false
          const schemaBytes = Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8')
          const namespace = inferToolNamespace(tool.name, server.name)

          // Reject stale settings or malformed arguments locally before prompting.
          // Recheck at dispatch because the user can revoke access while reviewing.
          const assertCallable = (args: JsonObject): void => {
            assertCurrent()
            try {
              if (!validArguments(tool.inputSchema, args))
                throw new McpFailure('Invalid MCP arguments. Check the tool input schema.', {
                  envelope: {
                    errorClass: 'validation',
                    retryable: true,
                    suggestedAction:
                      'Correct the tool arguments against its input schema and retry.',
                    detail: 'Invalid MCP arguments.'
                  }
                })
            } catch (error) {
              if (error instanceof McpFailure) throw error
              throw new McpFailure('Unsupported MCP input schema. Check the server definition.')
            }
          }
          const mcpTool: McpTool = {
            ...structuredClone(tool),
            serverId: server.id,
            serverName: server.name,
            namespace,
            annotations,
            schemaBytes,
            timeoutMs: effectiveServerTimeout,
            target: displayTarget(server),
            assertCallable,
            call: async (args, signal) => {
              assertCallable(args)
              return this.#withPooledConnection(
                server,
                revision,
                protocolMode,
                effectiveServerTimeout,
                signal,
                assertCurrent,
                {
                  prepare: async (connection, operationSignal, session) => {
                    const canSkipFullRead =
                      !isDestructive &&
                      connection.isOpened &&
                      !connection.isClosed &&
                      !connection.catalogDirty &&
                      session.lastCatalogVerifiedAt !== undefined &&
                      session.verifiedCatalogId === catalog.catalogId &&
                      session.verifiedServerName === catalog.name &&
                      session.verifiedServerVersion === catalog.version &&
                      connection.serverInfo?.name === catalog.name &&
                      connection.serverInfo?.version === catalog.version &&
                      this.#now() - session.lastCatalogVerifiedAt < this.#effectiveCatalogTtlMs()

                    if (canSkipFullRead) {
                      return
                    }

                    const fresh = await readCatalog(connection, operationSignal)
                    const freshCandidate = fresh.tools.find(
                      (candidate) => candidate.name === tool.name
                    )
                    if (
                      fresh.name !== catalog.name ||
                      fresh.version !== catalog.version ||
                      !freshCandidate ||
                      !isDeepStrictEqual(
                        normalizedExpected,
                        canonicalCatalogToolForComparison(freshCandidate)
                      )
                    ) {
                      throw new McpFailure(
                        'MCP server or tool changed. Test it again and review the tool before retrying.',
                        {
                          envelope: {
                            errorClass: 'schema_drift',
                            retryable: false,
                            suggestedAction:
                              'Rediscover and re-approve the updated MCP tool definition before calling it.',
                            detail: 'MCP server or tool definition changed since approval.'
                          }
                        }
                      )
                    }
                    session.lastCatalogVerifiedAt = this.#now()
                    session.verifiedCatalogId = catalog.catalogId
                    session.verifiedServerName = fresh.name
                    session.verifiedServerVersion = fresh.version
                  },
                  dispatch: (connection, operationSignal) =>
                    connection.call(tool.name, args, tool.inputSchema, operationSignal)
                }
              )
            }
          }
          return mcpTool
        })
    })
  }

  async close(): Promise<void> {
    this.#shutdown.abort()
    this.#tested.clear()
    const pending: Promise<void>[] = [...this.#closing]
    for (const serverId of this.#pool.keys()) {
      pending.push(this.#evictPooled(serverId))
    }
    if (!pending.length) return
    let timer: NodeJS.Timeout | undefined
    const bounded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, MCP_CLOSE_TIMEOUT_MS)
      timer.unref()
    })
    try {
      await Promise.race([Promise.allSettled(pending), bounded])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

export { DEFAULT_CATALOG_TTL_MS, McpServers }
export type { McpServersOptions }
