import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { canonicalJson } from '@main/data/canonical-json'
import type { JsonObject } from '@mico/ai-providers'
import type { McpTool } from '@mico/coding-agent'
import { MAX_MCP_CATALOG_TOOLS } from '@shared/ipc/schemas/mcp'
import {
  type Catalog,
  type CatalogTool,
  type SavedServerEntry,
  catalogSchema,
  displayServerTarget,
  inferToolNamespace,
  summarizeInputSchema
} from './catalog'
import {
  type Connection,
  McpFailure,
  clampMcpTimeoutMs,
  normalizeMcpToolAnnotations
} from './connection'
import { parameterHeaders } from './parameter-headers'
import type { McpConnectionPool, PooledSession } from './pool'
import { isMcpInputSchemaDeclarable, McpInputSchema, validArguments } from './tool-input'

export const DEFAULT_CATALOG_TTL_MS = 60_000
const MAX_CATALOG_PAGES = 64
const MAX_CATALOG_BYTES = 2 * 1024 * 1024

export type McpToolSchemaDigestInput = {
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly annotations?: CatalogTool['annotations']
  readonly title?: string
}

export function canonicalCatalogToolForComparison(tool: McpToolSchemaDigestInput): CatalogTool {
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

/**
 * Computes a deterministic 64-hex SHA-256 digest over the canonicalized MCP tool
 * definition used by revalidation so approval grants fail closed on schema drift.
 */
export function computeMcpToolSchemaDigest(tool: McpToolSchemaDigestInput): string {
  const canonical = canonicalCatalogToolForComparison(tool)
  const annotations = normalizeMcpToolAnnotations(canonical.annotations, canonical.title)
  const canonicalAnnotations: JsonObject = {
    readOnlyHint: annotations.readOnlyHint,
    destructiveHint: annotations.destructiveHint,
    idempotentHint: annotations.idempotentHint,
    openWorldHint: annotations.openWorldHint
  }
  if (annotations.title !== undefined) {
    canonicalAnnotations.title = annotations.title
  }
  const payload: JsonObject = {
    name: canonical.name,
    description: canonical.description,
    inputSchema: canonical.inputSchema,
    annotations: canonicalAnnotations
  }
  if (canonical.title !== undefined) {
    payload.title = canonical.title
  }
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex')
}

export async function readCatalog(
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

export function assertMcpToolArguments(
  tool: CatalogTool,
  args: JsonObject,
  assertCurrent: () => void
): void {
  assertCurrent()
  try {
    if (!validArguments(tool.inputSchema, args))
      throw new McpFailure('Invalid MCP arguments. Check the tool input schema.', {
        envelope: {
          errorClass: 'validation',
          retryable: true,
          suggestedAction: 'Correct the tool arguments against its input schema and retry.',
          detail: 'Invalid MCP arguments.'
        }
      })
  } catch (error) {
    if (error instanceof McpFailure) throw error
    throw new McpFailure('Unsupported MCP input schema. Check the server definition.')
  }
}

export interface RevalidateToolCatalogParams {
  connection: Connection
  operationSignal: AbortSignal
  session: PooledSession
  catalog: Catalog
  toolName: string
  normalizedExpected: CatalogTool
  isDestructive: boolean
  catalogTtlMs: number
  now: () => number
}

export async function revalidateToolCatalog(params: RevalidateToolCatalogParams): Promise<void> {
  const {
    connection,
    operationSignal,
    session,
    catalog,
    toolName,
    normalizedExpected,
    isDestructive,
    catalogTtlMs,
    now
  } = params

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
    now() - session.lastCatalogVerifiedAt < catalogTtlMs

  if (canSkipFullRead) {
    return
  }

  const fresh = await readCatalog(connection, operationSignal)
  const freshCandidate = fresh.tools.find((candidate) => candidate.name === toolName)
  if (
    fresh.name !== catalog.name ||
    fresh.version !== catalog.version ||
    !freshCandidate ||
    !isDeepStrictEqual(normalizedExpected, canonicalCatalogToolForComparison(freshCandidate))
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
  session.lastCatalogVerifiedAt = now()
  session.verifiedCatalogId = catalog.catalogId
  session.verifiedServerName = fresh.name
  session.verifiedServerVersion = fresh.version
}

export interface BuildServerSnapshotToolsParams {
  entry: SavedServerEntry
  pool: McpConnectionPool
  defaultTimeoutMs: number
  getCatalogTtlMs: () => number
  now: () => number
  assertCurrent: () => void
}

export function buildServerSnapshotTools(params: BuildServerSnapshotToolsParams): McpTool[] {
  const { entry, pool, defaultTimeoutMs, getCatalogTtlMs, now, assertCurrent } = params
  const { server, catalog, revision, protocolMode } = entry
  if (!server.enabled) return []

  const effectiveServerTimeout = clampMcpTimeoutMs(server.timeoutMs ?? defaultTimeoutMs)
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
        assertMcpToolArguments(tool, args, assertCurrent)
      }

      const callWithData: NonNullable<McpTool['callWithData']> = async (args, signal) => {
        assertCallable(args)
        return pool.withConnection(
          server,
          revision,
          protocolMode,
          effectiveServerTimeout,
          signal,
          assertCurrent,
          {
            prepare: (connection, operationSignal, session) =>
              revalidateToolCatalog({
                connection,
                operationSignal,
                session,
                catalog,
                toolName: tool.name,
                normalizedExpected,
                isDestructive,
                catalogTtlMs: getCatalogTtlMs(),
                now
              }),
            dispatch: (connection, operationSignal) =>
              connection.call(tool.name, args, tool.inputSchema, operationSignal)
          }
        )
      }

      return {
        ...structuredClone(tool),
        serverId: server.id,
        serverName: server.name,
        namespace,
        annotations,
        schemaBytes,
        timeoutMs: effectiveServerTimeout,
        target: displayServerTarget(server),
        assertCallable,
        callWithData,
        call: async (args, signal) => (await callWithData(args, signal)).text
      }
    })
}
