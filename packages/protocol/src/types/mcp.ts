import type { JsonObject } from './json'

const MCP_ERROR_CLASSES = [
  'validation',
  'auth',
  'rate_limit',
  'timeout',
  'transport',
  'tool_error',
  'schema_drift',
  'not_found',
  'unknown'
] as const

type McpErrorClass = (typeof MCP_ERROR_CLASSES)[number]

type McpToolAnnotations = {
  title?: string
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

type McpErrorEnvelope = {
  errorClass: McpErrorClass
  retryable: boolean
  suggestedAction: string
  detail: string
}

type McpCallInput = {
  serverId: string
  tool: string
  arguments: JsonObject
  extract?: string[]
}

type McpCallResult = {
  serverName: string
  text: string
  isTruncated: boolean
  redactedSecrets?: number
  handle?: string
  spillHint?: string
  extractedPaths?: string[]
}

type McpSearchTool = {
  serverId: string
  serverName: string
  name: string
  title?: string
  namespace?: string
  description: string
  inputSchema: JsonObject
  outputSchema?: JsonObject
  schemaDigest?: string
  schemaDeferred?: boolean
  schemaBytes?: number
  requiredParams?: string[]
  annotations?: McpToolAnnotations
}

type McpSearchResults = {
  tools: McpSearchTool[]
  nextOffset?: number
  schemaDeferred?: boolean
  schemaHint?: string
  abstained?: boolean
  corpusMissing?: boolean
  unmatchedTerms?: string[]
  disambiguationHints?: string[]
}

export type {
  McpCallInput,
  McpCallResult,
  McpErrorClass,
  McpErrorEnvelope,
  McpSearchResults,
  McpSearchTool,
  McpToolAnnotations
}
export { MCP_ERROR_CLASSES }
