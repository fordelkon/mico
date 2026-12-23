import * as z from 'zod'

const MAX_MCP_SERVERS = 64
const MAX_MCP_ALLOWED_TOOLS = 2048
const MAX_MCP_CATALOG_TOOLS = 512
const MIN_MCP_TIMEOUT_MS = 5_000
const DEFAULT_MCP_TIMEOUT_MS = 30_000
const MAX_MCP_TIMEOUT_MS = 120_000

const McpServerIdSchema = z.uuid()
const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const McpToolAnnotationsSchema = z.object({
  title: z.string().max(256).optional(),
  readOnlyHint: z.boolean(),
  destructiveHint: z.boolean(),
  idempotentHint: z.boolean(),
  openWorldHint: z.boolean()
})
const McpToolSummarySchema = z.object({
  name: toolName,
  title: z.string().max(256).optional(),
  description: z.string().max(2048),
  annotations: McpToolAnnotationsSchema.optional()
})
const McpDiscoverySchema = z.object({
  catalogId: z.uuid(),
  excluded: z.number().int().nonnegative().optional(),
  name: z.string().trim().min(1).max(128),
  version: z.string().trim().min(1).max(128),
  tools: z.array(McpToolSummarySchema).max(MAX_MCP_CATALOG_TOOLS)
})

function isEndpoint(value: string): boolean {
  if (!URL.canParse(value) || /[?#\\\s]/.test(value)) return false
  const url = new URL(value)
  if (url.username || url.password || !/^https?:\/\//i.test(value)) return false
  return url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

function isExecutable(value: string): boolean {
  if (/[\r\n\0"'|;&<>$]/.test(value)) return false
  if (!/^[\w.-]+$/.test(value) && !/^(?:[a-z]:[\\/]|\/)/i.test(value)) return false
  const file = value.split(/[\\/]/).at(-1) ?? ''
  return (
    /^[^\s]+$/.test(file) &&
    !/^(?:cmd|powershell|pwsh|sh|bash|zsh|fish|dash|ksh)(?:\.exe)?$/i.test(file)
  )
}

const fields = {
  id: McpServerIdSchema,
  catalogId: z.uuid().optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\r\n]+$/),
  enabled: z.boolean(),
  allowedTools: z
    .array(toolName)
    .max(MAX_MCP_ALLOWED_TOOLS)
    .refine((names) => new Set(names).size === names.length),
  timeoutMs: z.number().int().min(MIN_MCP_TIMEOUT_MS).max(MAX_MCP_TIMEOUT_MS).optional()
}
const http = z.object({
  ...fields,
  transport: z.literal('http'),
  url: z
    .string()
    .trim()
    .max(2048)
    .refine(
      isEndpoint,
      'Use an HTTPS endpoint or local HTTP URL without credentials, query parameters or fragments.'
    )
})
const stdio = z.object({
  ...fields,
  transport: z.literal('stdio'),
  command: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .refine(
      isExecutable,
      'Enter an executable name or absolute path. Put arguments in the separate list.'
    ),
  args: z
    .array(
      z
        .string()
        .max(1024)
        .refine(
          (arg) =>
            !/[\r\n\0]|(?:api[_-]?key|token|secret|password|authorization)(?:\s|=|:|$)|bearer\s/i.test(
              arg
            ),
          'Keep credentials out of MCP arguments.'
        )
    )
    .max(32)
    .refine((args) => JSON.stringify(args).length <= 3000, 'Use shorter MCP arguments.')
})
const McpServerSchema = z.discriminatedUnion('transport', [http, stdio])
const summary = {
  discovery: McpDiscoverySchema.optional(),
  connectionStatus: z.enum(['idle', 'opening', 'active', 'changed']).optional()
}
const McpServersSchema = z
  .array(z.discriminatedUnion('transport', [http.extend(summary), stdio.extend(summary)]))
  .max(MAX_MCP_SERVERS)

type McpServer = z.output<typeof McpServerSchema>
type McpDiscovery = z.output<typeof McpDiscoverySchema>
type McpSavedServer = z.output<typeof McpServersSchema>[number]
type McpToolAnnotations = z.output<typeof McpToolAnnotationsSchema>

export {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_CATALOG_TOOLS,
  MAX_MCP_SERVERS,
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
  McpServerIdSchema,
  McpToolAnnotationsSchema,
  McpToolSummarySchema,
  McpServerSchema,
  McpServersSchema,
  McpDiscoverySchema,
  type McpServer,
  type McpSavedServer,
  type McpDiscovery,
  type McpToolAnnotations
}
