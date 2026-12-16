import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { McpTool, McpToolSource } from '@mico/coding-agent'
import * as z from 'zod'
import { JsonDocument } from '@main/data/atomic-json'
import {
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_CATALOG_TOOLS,
  MAX_MCP_SERVERS,
  type McpDiscovery,
  McpDiscoverySchema,
  type McpSavedServer,
  type McpServer,
  McpServerSchema,
  McpServersSchema,
  McpToolSummarySchema
} from '@shared/ipc/schemas/mcp'
import { type Connection, McpFailure, withConnection } from './connection'
import { parameterHeaders } from './parameter-headers'
import { McpInputSchema, validArguments } from './tool-input'

const catalogSchema = McpDiscoverySchema.extend({
  tools: z
    .array(McpToolSummarySchema.extend({ inputSchema: McpInputSchema }))
    .max(MAX_MCP_CATALOG_TOOLS)
}).refine(
  (catalog) => new Set(catalog.tools.map((tool) => tool.name)).size === catalog.tools.length
)
const saved = z
  .object({ server: McpServerSchema, catalog: catalogSchema, revision: z.uuid() })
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
type DiscoveryAttempt = { target: string; catalog?: Catalog }
type Storage = z.output<typeof storage>
const maxStorage = 4 * 1024 * 1024

function target(server: McpServer): string {
  return server.transport === 'http' ? server.url : JSON.stringify([server.command, ...server.args])
}

async function readCatalog(connection: Connection): Promise<Catalog> {
  const { name, version } = await connection.open()
  const tools: Catalog['tools'] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  let excluded = 0
  do {
    const page = await connection.list(cursor)
    if (page.tools.length + tools.length + excluded > MAX_MCP_CATALOG_TOOLS)
      throw new McpFailure(
        `MCP catalog exceeded ${MAX_MCP_CATALOG_TOOLS} tools. Limit the tools exposed by the server.`
      )
    for (const tool of page.tools) {
      const inputSchema = McpInputSchema.safeParse(tool.inputSchema).data
      if (!inputSchema || (connection.mirrorsParameters && !parameterHeaders(inputSchema))) {
        excluded++
        continue
      }
      tools.push({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema
      })
    }
    cursor = page.nextCursor
    if (cursor && (cursors.has(cursor) || cursors.size >= 15))
      throw new McpFailure('MCP catalog exceeded 16 pages. Limit the tools exposed by the server.')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  const catalog = catalogSchema.parse({ name, version, tools, excluded, catalogId: randomUUID() })
  if (Buffer.byteLength(JSON.stringify(catalog)) > 256 * 1024)
    throw new McpFailure('MCP catalog exceeded 256 KiB. Limit the tools exposed by the server.')
  return catalog
}

/** Discovery is explicit. Loading settings and preparing turns only read local metadata. */
class McpServers implements McpToolSource {
  readonly #path: string
  readonly #shutdown = new AbortController()
  readonly #tested = new Map<string, DiscoveryAttempt>()
  #document?: JsonDocument<Storage>

  constructor(userDataPath: string) {
    this.#path = join(userDataPath, 'mcp-servers.json')
  }

  async initialize(): Promise<void> {
    let value: Storage = { version: 1, entries: [] }
    try {
      if ((await stat(this.#path)).size > maxStorage) throw new Error('File too large.')
      value = storage.parse(JSON.parse(await readFile(this.#path, 'utf8')))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return // Fail closed without preventing the rest of the workspace from opening.
    }
    this.#document = new JsonDocument(this.#path, value)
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
      this.#store.value.entries.map(({ server, catalog }) => ({ ...server, discovery: catalog }))
    )
  }

  async discover(input: McpServer, signal?: AbortSignal): Promise<McpDiscovery> {
    const server = McpServerSchema.parse(input)
    const test: DiscoveryAttempt = { target: target(server) }
    if (this.#tested.size >= MAX_MCP_SERVERS) this.#tested.delete(this.#tested.keys().next().value!)
    this.#tested.set(server.id, test)
    const combined = signal
      ? AbortSignal.any([signal, this.#shutdown.signal])
      : this.#shutdown.signal
    const catalog = await withConnection(server, combined, readCatalog)
    if (combined.aborted || this.#tested.get(server.id) !== test)
      throw new McpFailure('MCP discovery was cancelled. Test the server again.')
    test.catalog = catalog
    return McpDiscoverySchema.parse(catalog)
  }

  async save(input: McpServer): Promise<McpSavedServer[]> {
    const server = McpServerSchema.parse(input)
    const tested = this.#tested.get(server.id)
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
      const entry = { server, catalog, revision: randomUUID() }
      if (previous) entries[entries.indexOf(previous)] = entry
      else entries.push(entry)
      const result = storage.safeParse({ version, entries })
      if (!result.success || Buffer.byteLength(JSON.stringify(result.data)) > maxStorage)
        throw new McpFailure(
          `MCP settings support up to ${MAX_MCP_SERVERS} servers, ${MAX_MCP_ALLOWED_TOOLS} selected tools and 4 MiB. Remove a server or deselect tools.`
        )
      return result.data
    })
    if (this.#tested.get(server.id) === tested) this.#tested.delete(server.id)
    return this.list()
  }

  async remove(id: string): Promise<McpSavedServer[]> {
    this.#tested.delete(id)
    await this.#store.update((current) => ({
      ...current,
      entries: current.entries.filter((entry) => entry.server.id !== id)
    }))
    return this.list()
  }

  snapshot(): McpTool[] {
    if (!this.#document || this.#shutdown.signal.aborted) return []
    return this.#store.value.entries.flatMap(({ server, catalog, revision }) => {
      if (!server.enabled) return []
      const assertCurrent = (): void => {
        if (
          !this.#store.value.entries.some(
            (entry) => entry.server.id === server.id && entry.revision === revision
          )
        )
          throw new McpFailure('MCP settings changed. Review the server and start a new turn.')
      }
      return catalog.tools
        .filter((tool) => server.allowedTools.includes(tool.name))
        .map(
          (tool): McpTool => ({
            ...structuredClone(tool),
            serverId: server.id,
            serverName: server.name,
            target: target(server),
            call: async (args, signal) => {
              assertCurrent()
              try {
                if (!validArguments(tool.inputSchema, args))
                  throw new McpFailure('Invalid MCP arguments. Check the tool input schema.')
              } catch (error) {
                if (error instanceof McpFailure) throw error
                throw new McpFailure('Unsupported MCP input schema. Check the server definition.')
              }
              return withConnection(
                server,
                AbortSignal.any([signal, this.#shutdown.signal]),
                async (connection) => {
                  const fresh = await readCatalog(connection)
                  if (
                    fresh.name !== catalog.name ||
                    fresh.version !== catalog.version ||
                    !isDeepStrictEqual(
                      tool,
                      fresh.tools.find((candidate) => candidate.name === tool.name)
                    )
                  )
                    throw new McpFailure(
                      'MCP server or tool changed. Test it again and review the tool before retrying.'
                    )
                  assertCurrent()
                  return connection.call(tool.name, args, tool.inputSchema)
                }
              )
            }
          })
        )
    })
  }

  close(): void {
    this.#shutdown.abort()
    this.#tested.clear()
  }
}

export { McpServers }
