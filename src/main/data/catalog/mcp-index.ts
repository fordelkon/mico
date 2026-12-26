import type { JsonObject } from '@mico/ai-providers'
import { McpToolAnnotationsSchema, type McpToolAnnotations } from '@shared/ipc/schemas/mcp'
import * as z from 'zod'

import { buildFtsMatchQuery, expandIdentifiersForFts, splitDescriptionColumns } from './catalog-fts'
import type { CatalogDatabase } from './database'

type McpProtocolMode = 'modern' | 'legacy'

interface StoredMcpServerEntry {
  readonly serverId: string
  readonly name: string
  readonly transport: 'http' | 'stdio'
  readonly target: string
  readonly enabled: boolean
  readonly catalogId?: string
  readonly revision: string
  readonly serverInfoName?: string
  readonly serverInfoVersion?: string
  readonly protocolMode?: McpProtocolMode
  readonly timeoutMs?: number
}

interface StoredMcpToolEntry {
  readonly serverId: string
  readonly toolName: string
  readonly serverName: string
  readonly namespace: string
  readonly title?: string
  readonly description: string
  readonly positiveText?: string
  readonly negativeText?: string
  readonly paramNames: readonly string[]
  readonly inputSchema: JsonObject
  readonly schemaBytes: number
  readonly annotations: McpToolAnnotations
  readonly timeoutMs?: number
  readonly protocolMode?: McpProtocolMode
  readonly allowed: boolean
}

interface McpToolFtsSearchOptions {
  readonly serverId?: string
  readonly namespace?: string
  readonly onlyAllowed?: boolean
  readonly limit?: number
}

interface McpToolFtsSearchHit {
  readonly entry: StoredMcpToolEntry
  readonly bm25Rank: number
}

const ProtocolRowSchema = z.object({
  protocol_mode: z.enum(['modern', 'legacy']).nullable()
})

const McpServerRowSchema = z.object({
  server_id: z.string(),
  name: z.string(),
  transport: z.enum(['http', 'stdio']),
  target: z.string(),
  enabled: z.number().int(),
  catalog_id: z.string().nullable(),
  revision: z.string(),
  server_info_name: z.string().nullable(),
  server_info_version: z.string().nullable(),
  protocol_mode: z.enum(['modern', 'legacy']).nullable(),
  timeout_ms: z.number().int().nullable()
})

const McpToolRowSchema = z.object({
  server_id: z.string(),
  tool_name: z.string(),
  server_name: z.string(),
  namespace: z.string(),
  title: z.string().nullable(),
  description: z.string(),
  positive_text: z.string(),
  negative_text: z.string(),
  param_names: z.string(),
  input_schema_json: z.string(),
  schema_bytes: z.number().int().nonnegative(),
  annotations_json: z.string(),
  timeout_ms: z.number().int().nullable(),
  protocol_mode: z.enum(['modern', 'legacy']).nullable(),
  allowed: z.number().int()
})

const McpToolFtsRowSchema = McpToolRowSchema.extend({
  bm25_rank: z.number()
})

const JsonObjectSchema = z.record(z.string(), z.json())

type MutableMcpServerEntry = {
  serverId: string
  name: string
  transport: 'http' | 'stdio'
  target: string
  enabled: boolean
  catalogId?: string
  revision: string
  serverInfoName?: string
  serverInfoVersion?: string
  protocolMode?: McpProtocolMode
  timeoutMs?: number
}

type MutableMcpToolEntry = {
  serverId: string
  toolName: string
  serverName: string
  namespace: string
  title?: string
  description: string
  positiveText: string
  negativeText: string
  paramNames: readonly string[]
  inputSchema: JsonObject
  schemaBytes: number
  annotations: McpToolAnnotations
  timeoutMs?: number
  protocolMode?: McpProtocolMode
  allowed: boolean
}

function hydrateMcpServerRow(row: z.output<typeof McpServerRowSchema>): StoredMcpServerEntry {
  const entry: MutableMcpServerEntry = {
    serverId: row.server_id,
    name: row.name,
    transport: row.transport,
    target: row.target,
    enabled: row.enabled === 1,
    revision: row.revision
  }
  if (row.catalog_id !== null) entry.catalogId = row.catalog_id
  if (row.server_info_name !== null) entry.serverInfoName = row.server_info_name
  if (row.server_info_version !== null) entry.serverInfoVersion = row.server_info_version
  if (row.protocol_mode !== null) entry.protocolMode = row.protocol_mode
  if (row.timeout_ms !== null) entry.timeoutMs = row.timeout_ms
  return entry
}

function hydrateMcpToolRow(row: z.output<typeof McpToolRowSchema>): StoredMcpToolEntry {
  const schemaParsed = JsonObjectSchema.safeParse(JSON.parse(row.input_schema_json))
  const inputSchema: JsonObject = schemaParsed.success ? schemaParsed.data : { type: 'object' }
  const annotationsParsed = McpToolAnnotationsSchema.safeParse(JSON.parse(row.annotations_json))
  const annotations: McpToolAnnotations = annotationsParsed.success
    ? annotationsParsed.data
    : {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      }
  const paramNames = row.param_names
    .split(/\s+/)
    .map((param) => param.trim())
    .filter(Boolean)

  const entry: MutableMcpToolEntry = {
    serverId: row.server_id,
    toolName: row.tool_name,
    serverName: row.server_name,
    namespace: row.namespace,
    description: row.description,
    positiveText: row.positive_text,
    negativeText: row.negative_text,
    paramNames,
    inputSchema,
    schemaBytes: row.schema_bytes,
    annotations,
    allowed: row.allowed === 1
  }
  if (row.title !== null) entry.title = row.title
  if (row.timeout_ms !== null) entry.timeoutMs = row.timeout_ms
  if (row.protocol_mode !== null) entry.protocolMode = row.protocol_mode
  return entry
}

/** SQLite + FTS5 index for MCP servers, negotiated protocol modes, and tool discovery. */
class McpIndex {
  constructor(
    private readonly db: CatalogDatabase,
    private readonly bumpRevision: (now: number) => number
  ) {}

  syncMcpServer(
    server: StoredMcpServerEntry,
    tools: readonly StoredMcpToolEntry[],
    now = Date.now()
  ): number {
    return this.db.transaction(() => {
      const nextRev = this.bumpRevision(now)
      this.db.connection
        .prepare(`
          INSERT INTO mcp_servers (
            server_id, name, transport, target, enabled, catalog_id, revision,
            server_info_name, server_info_version, protocol_mode, timeout_ms,
            catalog_rev, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(server_id) DO UPDATE SET
            name = excluded.name,
            transport = excluded.transport,
            target = excluded.target,
            enabled = excluded.enabled,
            catalog_id = excluded.catalog_id,
            revision = excluded.revision,
            server_info_name = excluded.server_info_name,
            server_info_version = excluded.server_info_version,
            protocol_mode = excluded.protocol_mode,
            timeout_ms = excluded.timeout_ms,
            catalog_rev = excluded.catalog_rev,
            updated_at = excluded.updated_at
        `)
        .run(
          server.serverId,
          server.name,
          server.transport,
          server.target,
          server.enabled ? 1 : 0,
          server.catalogId ?? null,
          server.revision,
          server.serverInfoName ?? null,
          server.serverInfoVersion ?? null,
          server.protocolMode ?? null,
          server.timeoutMs ?? null,
          nextRev,
          now
        )

      this.db.connection.prepare('DELETE FROM mcp_tools WHERE server_id = ?').run(server.serverId)
      this.db.connection
        .prepare('DELETE FROM mcp_tools_fts WHERE server_id = ?')
        .run(server.serverId)

      const insertTool = this.db.connection.prepare(`
        INSERT INTO mcp_tools (
          server_id, tool_name, server_name, namespace, title, description,
          positive_text, negative_text, param_names, input_schema_json,
          schema_bytes, annotations_json, timeout_ms, protocol_mode,
          allowed, catalog_rev, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const insertToolFts = this.db.connection.prepare(`
        INSERT INTO mcp_tools_fts (
          server_id, tool_key, tool_name, server_namespace, param_names, positive_text, negative_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)

      for (const tool of tools) {
        const split = splitDescriptionColumns(tool.description)
        const positiveText = tool.positiveText ?? split.positiveText
        const negativeText = tool.negativeText ?? split.negativeText
        const paramNamesText = tool.paramNames.join(' ')
        const serverNamespace = `${tool.serverName} ${tool.namespace} ${tool.title ?? ''}`.trim()

        insertTool.run(
          tool.serverId,
          tool.toolName,
          tool.serverName,
          tool.namespace,
          tool.title ?? null,
          tool.description,
          positiveText,
          negativeText,
          paramNamesText,
          JSON.stringify(tool.inputSchema),
          tool.schemaBytes,
          JSON.stringify(tool.annotations),
          tool.timeoutMs ?? server.timeoutMs ?? null,
          tool.protocolMode ?? server.protocolMode ?? null,
          tool.allowed ? 1 : 0,
          nextRev,
          now
        )
        insertToolFts.run(
          tool.serverId,
          tool.toolName,
          expandIdentifiersForFts(tool.toolName),
          expandIdentifiersForFts(serverNamespace),
          expandIdentifiersForFts(paramNamesText),
          expandIdentifiersForFts(positiveText),
          expandIdentifiersForFts(negativeText)
        )
      }
      return nextRev
    })
  }

  removeMcpServer(serverId: string, now = Date.now()): number {
    return this.db.transaction(() => {
      this.db.connection.prepare('DELETE FROM mcp_tools_fts WHERE server_id = ?').run(serverId)
      this.db.connection.prepare('DELETE FROM mcp_servers WHERE server_id = ?').run(serverId)
      return this.bumpRevision(now)
    })
  }

  getServerProtocolMode(serverId: string, revision: string): McpProtocolMode | undefined {
    const row = this.db.connection
      .prepare('SELECT protocol_mode FROM mcp_servers WHERE server_id = ? AND revision = ?')
      .get(serverId, revision)
    const parsed = ProtocolRowSchema.safeParse(row)
    return parsed.success ? (parsed.data.protocol_mode ?? undefined) : undefined
  }

  setServerProtocolMode(
    serverId: string,
    revision: string,
    mode: McpProtocolMode,
    now = Date.now()
  ): void {
    this.db.transaction(() => {
      this.db.connection
        .prepare(
          'UPDATE mcp_servers SET protocol_mode = ?, updated_at = ? WHERE server_id = ? AND revision = ?'
        )
        .run(mode, now, serverId, revision)
      this.db.connection
        .prepare('UPDATE mcp_tools SET protocol_mode = ?, updated_at = ? WHERE server_id = ?')
        .run(mode, now, serverId)
    })
  }

  listMcpServers(): StoredMcpServerEntry[] {
    const rows = this.db.connection
      .prepare('SELECT * FROM mcp_servers ORDER BY name ASC, server_id ASC')
      .all()
    return rows.map((row) => hydrateMcpServerRow(McpServerRowSchema.parse(row)))
  }

  listMcpTools(options: { serverId?: string; onlyAllowed?: boolean } = {}): StoredMcpToolEntry[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (options.serverId) {
      clauses.push('server_id = ?')
      params.push(options.serverId)
    }
    if (options.onlyAllowed) {
      clauses.push('allowed = 1')
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.connection
      .prepare(`SELECT * FROM mcp_tools ${where} ORDER BY server_name ASC, tool_name ASC`)
      .all(...params)
    return rows.map((row) => hydrateMcpToolRow(McpToolRowSchema.parse(row)))
  }

  searchMcpToolsFts(query: string, options: McpToolFtsSearchOptions = {}): McpToolFtsSearchHit[] {
    // Search positive columns only (tool_name, server_namespace, param_names, positive_text).
    const columns = ['tool_name', 'server_namespace', 'param_names', 'positive_text'] as const
    const andQuery = buildFtsMatchQuery(query, columns, 'AND')
    if (!andQuery) return []
    const orQuery = buildFtsMatchQuery(query, columns, 'OR')
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)))

    const runQuery = (matchQuery: string): McpToolFtsSearchHit[] => {
      const clauses = ['mcp_tools_fts MATCH ?']
      const params: Array<string | number> = [matchQuery]
      if (options.onlyAllowed !== false) {
        clauses.push('t.allowed = 1')
      }
      if (options.serverId) {
        clauses.push('t.server_id = ?')
        params.push(options.serverId)
      }
      if (options.namespace) {
        clauses.push('lower(t.namespace) = lower(?)')
        params.push(options.namespace)
      }
      params.push(limit)

      const rows = this.db.connection
        .prepare(`
          SELECT t.*, bm25(mcp_tools_fts, 0.0, 0.0, 3.0, 2.0, 2.5, 1.0, 0.0) AS bm25_rank
          FROM mcp_tools_fts f
          JOIN mcp_tools t
            ON t.server_id = f.server_id AND t.tool_name = f.tool_key
          WHERE ${clauses.join(' AND ')}
          ORDER BY bm25_rank ASC, t.tool_name ASC
          LIMIT ?
        `)
        .all(...params)

      return rows.map((row) => {
        const parsed = McpToolFtsRowSchema.parse(row)
        return {
          entry: hydrateMcpToolRow(parsed),
          bm25Rank: parsed.bm25_rank
        }
      })
    }

    const exactHits = runQuery(andQuery)
    if (exactHits.length > 0 || !orQuery || orQuery === andQuery) return exactHits
    return runQuery(orQuery)
  }
}

export { McpIndex }
export type {
  McpProtocolMode,
  McpToolFtsSearchHit,
  McpToolFtsSearchOptions,
  StoredMcpServerEntry,
  StoredMcpToolEntry
}
