import type { McpPolicySettings } from '@shared/ipc/schemas/agent-settings'
import type {
  McpRuntimeName,
  McpSecretEnv,
  McpSecretHeader,
  McpServer
} from '@shared/ipc/schemas/mcp'

const MAX_MCP_SERVERS = 64
const MAX_MCP_ALLOWED_TOOLS = 2048
const MIN_MCP_TIMEOUT_MS = 5_000
const DEFAULT_MCP_TIMEOUT_MS = 30_000
const MAX_MCP_TIMEOUT_MS = 120_000

const DEFAULT_MCP_POLICY: McpPolicySettings = {
  includeOnline: true,
  defaultTimeoutSeconds: 30,
  catalogTtlSeconds: 60
}

type ValidationResult<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: string }

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/
const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const CREDENTIAL_NAME_PATTERN =
  /(?:api[_-]?key|token|secret|password|authorization|auth|cookie|private[_-]?key)/i
const CREDENTIAL_VALUE_PATTERN =
  /(?:bearer\s+\S|basic\s+\S|sk-ant-|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/i
const ARG_CREDENTIAL_PATTERN =
  /[\r\n\0]|(?:api[_-]?key|token|secret|password|authorization)(?:\s|=|:|$)|bearer\s/i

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

const MCP_RUNTIME_NAMES: ReadonlySet<string> = new Set(['npx', 'uvx', 'docker', 'node', 'python3'])

function isMcpRuntimeName(value: string): value is McpRuntimeName {
  return MCP_RUNTIME_NAMES.has(value)
}

function isSafeExternalUrl(raw?: string): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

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

function validateSafeHeaderName(raw: string): ValidationResult<string> {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 128 || !HTTP_HEADER_NAME_PATTERN.test(trimmed)) {
    return { ok: false, error: 'Enter a valid HTTP header name.' }
  }
  const lower = trimmed.toLowerCase()
  if (RESERVED_MCP_HEADERS.has(lower) || lower.startsWith('mcp-')) {
    return { ok: false, error: 'This header name is reserved by the transport or MCP protocol.' }
  }
  return { ok: true, data: trimmed }
}

function validateSafeEnvVar(raw: string): ValidationResult<string> {
  const trimmed = raw.trim()
  if (!ENV_VAR_NAME_PATTERN.test(trimmed)) {
    return { ok: false, error: 'Use uppercase letters, digits, and underscores.' }
  }
  if (
    BLOCKED_MCP_ENV_NAMES.has(trimmed) ||
    BLOCKED_MCP_ENV_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
  ) {
    return {
      ok: false,
      error: 'This environment variable cannot be overridden for security reasons.'
    }
  }
  return { ok: true, data: trimmed }
}

function validatePlainHeaders(
  headers: Record<string, string>
): ValidationResult<Record<string, string>> {
  const entries = Object.entries(headers)
  if (entries.length > 16) return { ok: false, error: 'Use at most 16 custom headers.' }
  const seen = new Set<string>()
  const normalized: Record<string, string> = {}
  for (const [key, value] of entries) {
    const keyCheck = validateSafeHeaderName(key)
    if (!keyCheck.ok) return keyCheck
    const lower = keyCheck.data.toLowerCase()
    if (seen.has(lower)) return { ok: false, error: 'Duplicate header name.' }
    seen.add(lower)
    if (CREDENTIAL_NAME_PATTERN.test(keyCheck.data)) {
      return {
        ok: false,
        error: 'Use Secret headers for Authorization, API key, or token headers.'
      }
    }
    if (value.length > 1024) return { ok: false, error: 'Header value is too long.' }
    if (/[\r\n\0]/.test(value)) {
      return { ok: false, error: 'Header values cannot contain line breaks.' }
    }
    if (CREDENTIAL_VALUE_PATTERN.test(value)) {
      return {
        ok: false,
        error: 'Store API keys, tokens, and credentials in Secrets instead of plain headers.'
      }
    }
    normalized[keyCheck.data] = value
  }
  return { ok: true, data: normalized }
}

function validatePlainEnv(env: Record<string, string>): ValidationResult<Record<string, string>> {
  const entries = Object.entries(env)
  if (entries.length > 32) {
    return { ok: false, error: 'Use at most 32 plain environment variables.' }
  }
  const normalized: Record<string, string> = {}
  for (const [key, value] of entries) {
    const keyCheck = validateSafeEnvVar(key)
    if (!keyCheck.ok) return keyCheck
    if (CREDENTIAL_NAME_PATTERN.test(keyCheck.data)) {
      return {
        ok: false,
        error: 'Use Secret environment variables for API keys, tokens, passwords, or secrets.'
      }
    }
    if (value.length > 1024) return { ok: false, error: 'Environment value is too long.' }
    if (/[\r\n\0]/.test(value)) {
      return { ok: false, error: 'Environment values cannot contain line breaks.' }
    }
    if (CREDENTIAL_VALUE_PATTERN.test(value)) {
      return {
        ok: false,
        error:
          'Store API keys, tokens, and credentials in Secrets instead of plain environment variables.'
      }
    }
    normalized[keyCheck.data] = value
  }
  return { ok: true, data: normalized }
}

function validateSecretHeader(input: {
  name: string
  secretId: string
  prefix: McpSecretHeader['prefix']
}): ValidationResult<McpSecretHeader> {
  const nameCheck = validateSafeHeaderName(input.name)
  if (!nameCheck.ok) return nameCheck
  if (!UUID_PATTERN.test(input.secretId)) {
    return { ok: false, error: 'Select a saved secret.' }
  }
  if (input.prefix !== '' && input.prefix !== 'Bearer ' && input.prefix !== 'Basic ') {
    return { ok: false, error: 'Select a valid header prefix.' }
  }
  return {
    ok: true,
    data: { name: nameCheck.data, secretId: input.secretId, prefix: input.prefix }
  }
}

function validateSecretEnv(input: {
  envVar: string
  secretId: string
}): ValidationResult<McpSecretEnv> {
  const envCheck = validateSafeEnvVar(input.envVar)
  if (!envCheck.ok) return envCheck
  if (!UUID_PATTERN.test(input.secretId)) {
    return { ok: false, error: 'Select a saved secret.' }
  }
  return { ok: true, data: { envVar: envCheck.data, secretId: input.secretId } }
}

function validateMcpSecretName(raw: string): ValidationResult<string> {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { ok: false, error: 'Enter a secret name.' }
  if (trimmed.length > 64) {
    return { ok: false, error: 'Secret name must be 64 characters or fewer.' }
  }
  if (!SECRET_NAME_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error:
        'Start with a letter or underscore. Use only letters, numbers, periods, hyphens, or underscores.'
    }
  }
  return { ok: true, data: trimmed }
}

function validateMcpSecretValue(raw: string): ValidationResult<string> {
  if (raw.length === 0) return { ok: false, error: 'Enter a secret value.' }
  if (raw.length > 8192) return { ok: false, error: 'Secret value is too large.' }
  return { ok: true, data: raw }
}

function validateMcpServer(candidate: McpServer): ValidationResult<McpServer> {
  if (!UUID_PATTERN.test(candidate.id)) return { ok: false, error: 'Invalid server ID.' }
  if (candidate.catalogId !== undefined && !UUID_PATTERN.test(candidate.catalogId)) {
    return { ok: false, error: 'Invalid catalog ID.' }
  }
  const name = candidate.name.trim()
  if (name.length === 0 || name.length > 64 || /[\r\n]/.test(name)) {
    return { ok: false, error: 'Enter a server name.' }
  }
  const description = candidate.description !== undefined ? candidate.description.trim() : undefined
  if (description !== undefined && description.length > 256) {
    return { ok: false, error: 'Description must be 256 characters or fewer.' }
  }
  if (candidate.allowedTools.length > MAX_MCP_ALLOWED_TOOLS) {
    return { ok: false, error: `Use at most ${MAX_MCP_ALLOWED_TOOLS} allowed tools.` }
  }
  if (new Set(candidate.allowedTools).size !== candidate.allowedTools.length) {
    return { ok: false, error: 'Duplicate allowed tool name.' }
  }
  for (const tool of candidate.allowedTools) {
    if (!TOOL_NAME_PATTERN.test(tool)) return { ok: false, error: 'Invalid tool name.' }
  }
  if (
    candidate.timeoutMs !== undefined &&
    (!Number.isInteger(candidate.timeoutMs) ||
      candidate.timeoutMs < MIN_MCP_TIMEOUT_MS ||
      candidate.timeoutMs > MAX_MCP_TIMEOUT_MS)
  ) {
    return { ok: false, error: 'Timeout must be between 5 and 120 seconds.' }
  }

  if (candidate.transport === 'http') {
    const url = candidate.url.trim()
    if (url.length > 2048 || !isEndpoint(url)) {
      return {
        ok: false,
        error:
          'Use an HTTPS endpoint or local HTTP URL without credentials, query parameters or fragments.'
      }
    }
    let headers: Record<string, string> | undefined
    if (candidate.headers !== undefined) {
      const checked = validatePlainHeaders(candidate.headers)
      if (!checked.ok) return checked
      headers = checked.data
    }
    let secretHeaders: McpSecretHeader[] | undefined
    if (candidate.secretHeaders !== undefined) {
      if (candidate.secretHeaders.length > 8) {
        return { ok: false, error: 'Up to 8 secret headers are supported per HTTP server.' }
      }
      const seen = new Set<string>()
      secretHeaders = []
      for (const item of candidate.secretHeaders) {
        const checked = validateSecretHeader(item)
        if (!checked.ok) return checked
        const lower = checked.data.name.toLowerCase()
        if (seen.has(lower)) return { ok: false, error: 'Duplicate secret header name.' }
        seen.add(lower)
        secretHeaders.push(checked.data)
      }
    }
    const server: Extract<McpServer, { transport: 'http' }> = {
      id: candidate.id,
      name,
      enabled: candidate.enabled,
      allowedTools: candidate.allowedTools,
      transport: 'http',
      url
    }
    if (candidate.catalogId !== undefined) server.catalogId = candidate.catalogId
    if (description !== undefined) server.description = description
    if (candidate.timeoutMs !== undefined) server.timeoutMs = candidate.timeoutMs
    if (headers !== undefined) server.headers = headers
    if (secretHeaders !== undefined) server.secretHeaders = secretHeaders
    return { ok: true, data: server }
  }

  const command = candidate.command.trim()
  if (command.length === 0 || command.length > 1024 || !isExecutable(command)) {
    return {
      ok: false,
      error: 'Enter an executable name or absolute path. Put arguments in the separate list.'
    }
  }
  if (candidate.args.length > 32) {
    return { ok: false, error: 'Use at most 32 MCP arguments.' }
  }
  for (const arg of candidate.args) {
    if (arg.length > 1024) return { ok: false, error: 'MCP argument is too long.' }
    if (ARG_CREDENTIAL_PATTERN.test(arg)) {
      return { ok: false, error: 'Keep credentials out of MCP arguments.' }
    }
  }
  if (JSON.stringify(candidate.args).length > 3000) {
    return { ok: false, error: 'Use shorter MCP arguments.' }
  }
  let env: Record<string, string> | undefined
  if (candidate.env !== undefined) {
    const checked = validatePlainEnv(candidate.env)
    if (!checked.ok) return checked
    env = checked.data
  }
  let secretEnv: McpSecretEnv[] | undefined
  if (candidate.secretEnv !== undefined) {
    if (candidate.secretEnv.length > 16) {
      return { ok: false, error: 'Up to 16 secret environment variables are supported.' }
    }
    const seen = new Set<string>()
    secretEnv = []
    for (const item of candidate.secretEnv) {
      const checked = validateSecretEnv(item)
      if (!checked.ok) return checked
      if (seen.has(checked.data.envVar)) {
        return { ok: false, error: 'Duplicate secret environment variable.' }
      }
      seen.add(checked.data.envVar)
      secretEnv.push(checked.data)
    }
  }

  const server: Extract<McpServer, { transport: 'stdio' }> = {
    id: candidate.id,
    name,
    enabled: candidate.enabled,
    allowedTools: candidate.allowedTools,
    transport: 'stdio',
    command,
    args: candidate.args
  }
  if (candidate.catalogId !== undefined) server.catalogId = candidate.catalogId
  if (description !== undefined) server.description = description
  if (candidate.timeoutMs !== undefined) server.timeoutMs = candidate.timeoutMs
  if (env !== undefined) server.env = env
  if (secretEnv !== undefined) server.secretEnv = secretEnv
  return { ok: true, data: server }
}

export {
  DEFAULT_MCP_POLICY,
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_SERVERS,
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
  isMcpRuntimeName,
  isSafeExternalUrl,
  validateMcpSecretName,
  validateMcpSecretValue,
  validateMcpServer,
  validatePlainEnv,
  validatePlainHeaders,
  validateSafeEnvVar,
  validateSafeHeaderName,
  validateSecretEnv,
  validateSecretHeader,
  type ValidationResult
}
