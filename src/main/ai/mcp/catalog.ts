import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import type { CatalogStore, StoredMcpServerEntry, StoredMcpToolEntry } from '@main/data/catalog'
import type { SecretResolver } from '@main/security/secret-vault'
import {
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_CATALOG_TOOLS,
  MAX_MCP_SERVERS,
  McpDiscoverySchema,
  type McpServer,
  McpServerSchema,
  type McpToolInputProperty,
  type McpToolInputSummary,
  McpToolSummarySchema
} from '@shared/ipc/schemas/mcp'
import { McpFailure, normalizeMcpToolAnnotations, type McpProtocolMode } from './connection'
import { McpInputSchema } from './tool-input'

export interface ResolvedMcpSecrets {
  extraHeaders?: Record<string, string>
  extraEnv?: Record<string, string>
  secretValues: string[]
}

export const MAX_STORAGE_BYTES = 16 * 1024 * 1024

export const catalogToolSchema = McpToolSummarySchema.extend({ inputSchema: McpInputSchema })
export const catalogSchema = McpDiscoverySchema.extend({
  tools: z.array(catalogToolSchema).max(MAX_MCP_CATALOG_TOOLS)
}).refine(
  (catalog) => new Set(catalog.tools.map((tool) => tool.name)).size === catalog.tools.length
)
export const savedServerSchema = z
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
export const storageSchema = z
  .object({ version: z.literal(1), entries: z.array(savedServerSchema).max(MAX_MCP_SERVERS) })
  .refine(
    ({ entries }) =>
      new Set(entries.map((entry) => entry.server.id)).size === entries.length &&
      entries.reduce((count, entry) => count + entry.server.allowedTools.length, 0) <=
        MAX_MCP_ALLOWED_TOOLS
  )

export type Catalog = z.output<typeof catalogSchema>
export type CatalogTool = Catalog['tools'][number]
export type SavedServerEntry = z.output<typeof savedServerSchema>
export type McpServerStorage = z.output<typeof storageSchema>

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

const schemaString = z.string()

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== undefined && value !== null && !Array.isArray(value) && Object(value) === value
}

export function serverTargetKey(server: McpServer): string {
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

export function displayServerTarget(server: McpServer): string {
  if (server.transport === 'http') return server.url
  return server.args.length > 0 ? `${server.command} ${server.args.join(' ')}` : server.command
}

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

export function summarizeInputSchema(inputSchema: JsonObject): McpToolInputSummary | undefined {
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

export function extractTopLevelParamNames(inputSchema: JsonObject): string[] {
  return isJsonObject(inputSchema.properties) ? Object.keys(inputSchema.properties) : []
}

export function inferToolNamespace(toolName: string, serverName: string): string {
  const dotted = /^([a-z0-9-]+)[./:]/i.exec(toolName)
  if (dotted) return dotted[1].toLowerCase()
  return serverName.trim().toLowerCase().replace(/\s+/g, '-')
}

export function serverReferencesSecret(server: McpServer, secretId: string): boolean {
  return server.transport === 'http'
    ? (server.secretHeaders?.some((item) => item.secretId === secretId) ?? false)
    : (server.secretEnv?.some((item) => item.secretId === secretId) ?? false)
}

export function resolveServerSecrets(
  server: McpServer,
  secretResolver: SecretResolver | undefined
): ResolvedMcpSecrets {
  const secretValues: string[] = []
  if (server.transport === 'http') {
    const extraHeaders: Record<string, string> = server.headers ? { ...server.headers } : {}
    if (server.secretHeaders?.length) {
      if (!secretResolver) {
        throw new McpFailure(
          `Secrets vault is unavailable for MCP server “${server.name}”. Update credentials in MCP settings.`
        )
      }
      for (const item of server.secretHeaders) {
        const value = secretResolver.resolve(item.secretId)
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
    return Object.keys(extraHeaders).length > 0 ? { extraHeaders, secretValues } : { secretValues }
  }
  const extraEnv: Record<string, string> = server.env ? { ...server.env } : {}
  if (server.secretEnv?.length) {
    if (!secretResolver) {
      throw new McpFailure(
        `Secrets vault is unavailable for MCP server “${server.name}”. Update credentials in MCP settings.`
      )
    }
    for (const item of server.secretEnv) {
      const value = secretResolver.resolve(item.secretId)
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

export function syncEntryToCatalogStore(
  catalogStore: CatalogStore,
  entry: SavedServerEntry,
  protocolMode: McpProtocolMode | undefined,
  nowMs: number
): void {
  const allowedSet = new Set(entry.server.allowedTools)
  const serverRecord: MutableStoredMcpServerEntry = {
    serverId: entry.server.id,
    name: entry.server.name,
    transport: entry.server.transport,
    target: serverTargetKey(entry.server),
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
  catalogStore.syncMcpServer(storedServer, toolRecords, nowMs)
}
