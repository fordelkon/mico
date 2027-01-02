import type { McpToolAnnotations } from '@mico/protocol'
import { McpToolAnnotationsSchema } from '@mico/protocol/schemas'
import * as z from 'zod'

const MAX_MCP_SERVERS = 64
const MAX_MCP_ALLOWED_TOOLS = 2048
const MAX_MCP_CATALOG_TOOLS = 512
const MIN_MCP_TIMEOUT_MS = 5_000
const DEFAULT_MCP_TIMEOUT_MS = 30_000
const MAX_MCP_TIMEOUT_MS = 120_000

const RESERVED_MCP_HEADERS = new Set([
  'host',
  'cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'origin',
  'referer',
  'proxy-authorization',
  'mcp-protocol-version',
  'mcp-session-id',
  'mcp-method',
  'mcp-name'
])

const BLOCKED_MCP_ENV_PREFIXES = ['LD_', 'DYLD_', 'ELECTRON_', 'PYTHON']
const BLOCKED_MCP_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'USER',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'RUBYOPT',
  'PERL5OPT',
  'IFS',
  'ENV',
  'BASH_ENV'
])

const McpSafeHeaderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, 'Enter a valid HTTP header name.')
  .refine(
    (name) =>
      !RESERVED_MCP_HEADERS.has(name.toLowerCase()) && !name.toLowerCase().startsWith('mcp-'),
    'This header name is reserved by the transport or MCP protocol.'
  )

const McpSecretHeaderSchema = z.strictObject({
  name: McpSafeHeaderNameSchema,
  secretId: z.uuid(),
  prefix: z.enum(['', 'Bearer ', 'Basic ']).default('')
})

const McpSafeEnvVarSchema = z
  .string()
  .trim()
  .regex(/^[A-Z_][A-Z0-9_]{0,63}$/, 'Use uppercase letters, digits, and underscores.')
  .refine(
    (name) =>
      !BLOCKED_MCP_ENV_NAMES.has(name) &&
      !BLOCKED_MCP_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)),
    'This environment variable cannot be overridden for security reasons.'
  )

const McpSecretEnvSchema = z.strictObject({
  envVar: McpSafeEnvVarSchema,
  secretId: z.uuid()
})

const CREDENTIAL_NAME_PATTERN =
  /(?:api[_-]?key|token|secret|password|authorization|auth|cookie|private[_-]?key)/i
const CREDENTIAL_VALUE_PATTERN =
  /(?:bearer\s+\S|basic\s+\S|sk-ant-|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/i

const McpPlainHeaderValueSchema = z
  .string()
  .max(1024)
  .refine((value) => !/[\r\n\0]/.test(value), 'Header values cannot contain line breaks.')
  .refine(
    (value) => !CREDENTIAL_VALUE_PATTERN.test(value),
    'Store API keys, tokens, and credentials in Secrets instead of plain headers.'
  )

const McpPlainHeadersSchema = z
  .record(McpSafeHeaderNameSchema, McpPlainHeaderValueSchema)
  .refine((headers) => Object.keys(headers).length <= 16, 'Use at most 16 custom headers.')
  .refine((headers) => {
    const lowerNames = Object.keys(headers).map((name) => name.toLowerCase())
    return new Set(lowerNames).size === lowerNames.length
  }, 'Duplicate header name.')
  .refine(
    (headers) => Object.keys(headers).every((name) => !CREDENTIAL_NAME_PATTERN.test(name)),
    'Use Secret headers for Authorization, API key, or token headers.'
  )

const McpPlainEnvValueSchema = z
  .string()
  .max(1024)
  .refine((value) => !/[\r\n\0]/.test(value), 'Environment values cannot contain line breaks.')
  .refine(
    (value) => !CREDENTIAL_VALUE_PATTERN.test(value),
    'Store API keys, tokens, and credentials in Secrets instead of plain environment variables.'
  )

const McpPlainEnvSchema = z
  .record(McpSafeEnvVarSchema, McpPlainEnvValueSchema)
  .refine((env) => Object.keys(env).length <= 32, 'Use at most 32 plain environment variables.')
  .refine(
    (env) => Object.keys(env).every((name) => !CREDENTIAL_NAME_PATTERN.test(name)),
    'Use Secret environment variables for API keys, tokens, passwords, or secrets.'
  )

const McpServerIdSchema = z.uuid()
const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const McpToolInputPropertySchema = z.object({
  name: z.string().min(1).max(64),
  type: z.string().min(1).max(64),
  description: z.string().max(512).optional(),
  required: z.boolean()
})
const McpToolInputSummarySchema = z.object({
  required: z.array(z.string().min(1).max(64)).max(64),
  properties: z.array(McpToolInputPropertySchema).max(64)
})
const McpToolSummarySchema = z.object({
  name: toolName,
  title: z.string().max(256).optional(),
  description: z.string().max(2048),
  annotations: McpToolAnnotationsSchema.optional(),
  inputSummary: McpToolInputSummarySchema.optional()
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
  description: z.string().trim().max(256).optional(),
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
    ),
  headers: McpPlainHeadersSchema.optional(),
  secretHeaders: z
    .array(McpSecretHeaderSchema)
    .max(8)
    .refine(
      (items) => new Set(items.map((item) => item.name.toLowerCase())).size === items.length,
      'Duplicate secret header name.'
    )
    .optional()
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
    .refine((args) => JSON.stringify(args).length <= 3000, 'Use shorter MCP arguments.'),
  env: McpPlainEnvSchema.optional(),
  secretEnv: z
    .array(McpSecretEnvSchema)
    .max(16)
    .refine(
      (items) => new Set(items.map((item) => item.envVar)).size === items.length,
      'Duplicate secret environment variable.'
    )
    .optional()
})
const McpServerSchema = z.discriminatedUnion('transport', [http, stdio])
const discoveryRequest = { requestId: z.uuid().optional() }
const McpDiscoveryRequestSchema = z.discriminatedUnion('transport', [
  http.extend(discoveryRequest),
  stdio.extend(discoveryRequest)
])
const McpProtocolModeSchema = z.enum(['modern', 'legacy'])
type McpProtocolMode = z.infer<typeof McpProtocolModeSchema>

const summary = {
  discovery: McpDiscoverySchema.optional(),
  connectionStatus: z.enum(['idle', 'opening', 'active', 'changed']).optional(),
  protocolMode: McpProtocolModeSchema.optional()
}
const McpServersSchema = z
  .array(z.discriminatedUnion('transport', [http.extend(summary), stdio.extend(summary)]))
  .max(MAX_MCP_SERVERS)

const McpRuntimeNameSchema = z.enum(['npx', 'uvx', 'docker', 'node', 'python3'])

const McpMarketplaceParamSchema = z.object({
  key: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().max(512).optional(),
  placeholder: z.string().max(256).optional(),
  defaultValue: z.string().max(512).optional(),
  required: z.boolean().default(false),
  secret: z.boolean().default(false),
  kind: z.enum(['text', 'path', 'url', 'secret']).default('text'),
  envVar: z.string().trim().max(64).optional(),
  headerName: z.string().trim().max(128).optional(),
  headerPrefix: z.enum(['', 'Bearer ', 'Basic ']).optional()
})

const McpMarketplaceMethodSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().max(512).optional(),
  transport: z.enum(['stdio', 'http']),
  command: z.string().max(256).optional(),
  args: z.array(z.string().max(512)).max(32).optional(),
  env: z.record(z.string().max(64), z.string().max(512)).optional(),
  url: z.string().max(2048).optional(),
  headers: z.record(z.string().max(128), z.string().max(512)).optional(),
  prerequisites: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  parameters: z.array(McpMarketplaceParamSchema).max(32).default([])
})

const McpMarketplaceServerSchema = z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().max(1024),
  author: z.string().trim().min(1).max(128),
  category: z.string().trim().min(1).max(64),
  tags: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  url: z.string().max(2048).optional(),
  verified: z.boolean().default(false),
  featured: z.boolean().default(false),
  installations: z.array(McpMarketplaceMethodSchema).min(1).max(8)
})

const McpMarketplaceRequestSchema = z
  .strictObject({
    refresh: z.boolean().optional(),
    includeOnline: z.boolean().optional()
  })
  .optional()

const McpAvailableRuntimesSchema = z.object({
  npx: z.boolean(),
  uvx: z.boolean(),
  docker: z.boolean(),
  node: z.boolean(),
  python3: z.boolean()
})

const McpMarketplaceResponseSchema = z.object({
  servers: z.array(McpMarketplaceServerSchema).max(500),
  source: z.enum(['online', 'builtin']),
  fetchedAt: z.string(),
  warning: z.string().max(512).optional(),
  availableRuntimes: McpAvailableRuntimesSchema
})

type McpServer = z.output<typeof McpServerSchema>
type McpDiscovery = z.output<typeof McpDiscoverySchema>
type McpSavedServer = z.output<typeof McpServersSchema>[number]
type McpToolInputProperty = z.output<typeof McpToolInputPropertySchema>
type McpToolInputSummary = z.output<typeof McpToolInputSummarySchema>
type McpSecretHeader = z.output<typeof McpSecretHeaderSchema>
type McpSecretEnv = z.output<typeof McpSecretEnvSchema>
type McpRuntimeName = z.output<typeof McpRuntimeNameSchema>
type McpAvailableRuntimes = z.output<typeof McpAvailableRuntimesSchema>
type McpMarketplaceParam = z.output<typeof McpMarketplaceParamSchema>
type McpMarketplaceMethod = z.output<typeof McpMarketplaceMethodSchema>
type McpMarketplaceServer = z.output<typeof McpMarketplaceServerSchema>
type McpMarketplaceRequest = z.output<typeof McpMarketplaceRequestSchema>
type McpMarketplaceResponse = z.output<typeof McpMarketplaceResponseSchema>

export {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_CATALOG_TOOLS,
  MAX_MCP_SERVERS,
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
  McpAvailableRuntimesSchema,
  McpDiscoverySchema,
  McpDiscoveryRequestSchema,
  McpMarketplaceMethodSchema,
  McpMarketplaceParamSchema,
  McpMarketplaceRequestSchema,
  McpMarketplaceResponseSchema,
  McpMarketplaceServerSchema,
  CREDENTIAL_VALUE_PATTERN,
  McpPlainEnvSchema,
  McpPlainHeadersSchema,
  McpProtocolModeSchema,
  McpRuntimeNameSchema,
  McpSafeEnvVarSchema,
  McpSafeHeaderNameSchema,
  McpSecretEnvSchema,
  McpSecretHeaderSchema,
  McpServerIdSchema,
  McpServerSchema,
  McpServersSchema,
  McpToolAnnotationsSchema,
  McpToolInputPropertySchema,
  McpToolInputSummarySchema,
  McpToolSummarySchema,
  isEndpoint,
  isExecutable,
  type McpAvailableRuntimes,
  type McpDiscovery,
  type McpMarketplaceMethod,
  type McpMarketplaceParam,
  type McpMarketplaceRequest,
  type McpMarketplaceResponse,
  type McpMarketplaceServer,
  type McpProtocolMode,
  type McpRuntimeName,
  type McpSavedServer,
  type McpSecretEnv,
  type McpSecretHeader,
  type McpServer,
  type McpToolAnnotations,
  type McpToolInputProperty,
  type McpToolInputSummary
}
