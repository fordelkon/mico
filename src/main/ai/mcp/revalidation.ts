import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { canonicalJson } from '@main/data/canonical-json'
import type { JsonObject } from '@mico/ai-providers'
import type { McpTool } from '@mico/coding-agent/knowledge'
import { MAX_MCP_CATALOG_TOOLS, type McpToolAnnotations } from '@shared/ipc/schemas/mcp'
import {
  type Catalog,
  type CatalogTool,
  catalogSchema,
  displayServerTarget,
  inferToolNamespace,
  type SavedServerEntry,
  summarizeInputSchema
} from './catalog'
import type { Connection } from './connection'
import { clampMcpTimeoutMs, McpFailure, normalizeMcpToolAnnotations } from './errors'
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

type CanonicalCatalogTool = CatalogTool & { annotations: McpToolAnnotations }

export function canonicalCatalogToolForComparison(
  tool: McpToolSchemaDigestInput
): CanonicalCatalogTool {
  const normalized: CanonicalCatalogTool = {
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
  const { annotations } = canonical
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

function catalogDrift(): McpFailure {
  return new McpFailure(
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
    // A notification during pagination invalidates even the pages already read.
    if (connection.catalogDirty) throw catalogDrift()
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

function assertMcpToolArguments(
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

interface RevalidateToolCatalogParams {
  connection: Connection
  operationSignal: AbortSignal
  session: PooledSession
  catalog: Catalog
  toolName: string
  isDestructive: boolean
  catalogTtlMs: number
  now: () => number
}

async function revalidateToolCatalog(params: RevalidateToolCatalogParams): Promise<void> {
  const {
    connection,
    operationSignal,
    session,
    catalog,
    toolName,
    isDestructive,
    catalogTtlMs,
    now
  } = params

  const cached = session.verifiedCatalog
  const canSkipFullRead =
    !isDestructive &&
    connection.isOpened &&
    !connection.isClosed &&
    !connection.catalogDirty &&
    cached?.catalogId === catalog.catalogId &&
    cached.name === catalog.name &&
    cached.version === catalog.version &&
    connection.serverInfo?.name === catalog.name &&
    connection.serverInfo?.version === catalog.version &&
    now() - cached.verifiedAt < catalogTtlMs

  if (canSkipFullRead) {
    if (!cached.matchingTools.has(toolName)) throw catalogDrift()
    return
  }

  const fresh = await readCatalog(connection, operationSignal)
  if (fresh.name !== catalog.name || fresh.version !== catalog.version) throw catalogDrift()

  // Replace the entire match set on every refresh. A verified sibling cannot
  // authorize a tool that changed or disappeared from this listing.
  const byName = new Map(fresh.tools.map((tool) => [tool.name, tool]))
  const matchingTools = new Set<string>()
  for (const expected of catalog.tools) {
    const actual = byName.get(expected.name)
    if (
      actual &&
      isDeepStrictEqual(
        canonicalCatalogToolForComparison(expected),
        canonicalCatalogToolForComparison(actual)
      )
    ) {
      matchingTools.add(expected.name)
    }
  }
  if (!matchingTools.has(toolName)) throw catalogDrift()
  session.verifiedCatalog = {
    catalogId: catalog.catalogId,
    name: fresh.name,
    version: fresh.version,
    verifiedAt: now(),
    matchingTools
  }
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
      const annotations = normalizeMcpToolAnnotations(tool.annotations, tool.title)
      const isDestructive = annotations.destructiveHint !== false
      const schemaBytes = Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8')
      const namespace = inferToolNamespace(tool.name, server.name)
      const schemaDigest = computeMcpToolSchemaDigest({ ...tool, annotations })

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
                isDestructive,
                catalogTtlMs: getCatalogTtlMs(),
                now
              }),
            dispatch: (connection, operationSignal) => {
              // Preparation awaits the listing before the pool resumes dispatch.
              if (connection.catalogDirty) throw catalogDrift()
              return connection.call(tool.name, args, tool.inputSchema, operationSignal)
            }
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
        schemaDigest,
        timeoutMs: effectiveServerTimeout,
        target: displayServerTarget(server),
        assertCallable,
        callWithData,
        call: async (args, signal) => (await callWithData(args, signal)).text
      }
    })
}
