import type { McpServer } from '@shared/ipc/schemas/mcp'

import {
  MAX_MCP_SERVERS,
  validateMcpServer,
  validatePlainEnv,
  validatePlainHeaders,
  validateSafeEnvVar,
  validateSafeHeaderName
} from './mcp-validation'

const CREDENTIAL_KEY_PATTERN =
  /(?:api[_-]?key|token|secret|password|authorization|auth|cookie|private[_-]?key|credential)/i
const CREDENTIAL_VAL_PATTERN =
  /(?:bearer\s+\S|basic\s+\S|sk-ant-|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/i

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

type RawServerEntry = {
  name?: string
  description?: string
  type?: string
  url?: string
  headers?: Record<string, string>
  command?: string
  args?: Array<string | number | boolean>
  env?: Record<string, string>
}

type ImportedServerCandidate = {
  readonly server: McpServer
  readonly quarantinedSecrets: readonly string[]
  readonly droppedKeys: readonly string[]
}

type SplitEnvResult = {
  readonly plainEnv: Record<string, string>
  readonly quarantinedSecrets: string[]
  readonly droppedKeys: string[]
}

type SplitHeaderResult = {
  readonly plainHeaders: Record<string, string>
  readonly quarantinedSecrets: string[]
  readonly droppedKeys: string[]
}

function isJsonRecord(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return (
    value !== undefined &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  )
}

function isJsonString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isJsonNumber(value: JsonValue | undefined): value is number {
  return Object.prototype.toString.call(value) === '[object Number]'
}

function isJsonBoolean(value: JsonValue | undefined): value is boolean {
  return Object.prototype.toString.call(value) === '[object Boolean]'
}

function parseStringRecord(
  value: JsonValue | undefined
): Record<string, string> | null | undefined {
  if (value === undefined) return undefined
  if (!isJsonRecord(value)) return null
  const result: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (!isJsonString(v)) return null
    result[k] = v
  }
  return result
}

function parseRawServerEntry(value: JsonValue): RawServerEntry | null {
  if (!isJsonRecord(value)) return null
  const entry: RawServerEntry = {}

  if (value.name !== undefined) {
    if (!isJsonString(value.name)) return null
    const trimmed = value.name.trim()
    if (trimmed.length === 0 || trimmed.length > 64) return null
    entry.name = trimmed
  }
  if (value.description !== undefined) {
    if (!isJsonString(value.description)) return null
    const trimmed = value.description.trim()
    if (trimmed.length > 256) return null
    entry.description = trimmed
  }
  if (value.type !== undefined) {
    if (!isJsonString(value.type)) return null
    entry.type = value.type
  }
  if (value.url !== undefined) {
    if (!isJsonString(value.url)) return null
    entry.url = value.url
  }
  if (value.command !== undefined) {
    if (!isJsonString(value.command)) return null
    entry.command = value.command
  }

  const headers = parseStringRecord(value.headers)
  if (headers === null) return null
  if (headers !== undefined) entry.headers = headers

  const env = parseStringRecord(value.env)
  if (env === null) return null
  if (env !== undefined) entry.env = env

  if (value.args !== undefined) {
    if (!Array.isArray(value.args)) return null
    const args: Array<string | number | boolean> = []
    for (const item of value.args) {
      if (isJsonString(item) || isJsonNumber(item) || isJsonBoolean(item)) {
        args.push(item)
      } else {
        return null
      }
    }
    entry.args = args
  }

  return entry
}

function parseWrappedServers(value: JsonValue): Record<string, RawServerEntry> | null {
  if (!isJsonRecord(value)) return null
  const container =
    value.mcpServers !== undefined
      ? value.mcpServers
      : value.servers !== undefined
        ? value.servers
        : undefined
  if (!isJsonRecord(container)) return null
  const result: Record<string, RawServerEntry> = {}
  for (const [name, rawEntry] of Object.entries(container)) {
    if (name.length === 0 || name.length > 64) return null
    const parsed = parseRawServerEntry(rawEntry)
    if (!parsed) return null
    result[name] = parsed
  }
  return result
}

function splitEnvEntries(rawEnv?: Record<string, string>): SplitEnvResult {
  const plainEnv: Record<string, string> = {}
  const quarantinedSecrets: string[] = []
  const droppedKeys: string[] = []
  if (!rawEnv) return { plainEnv, quarantinedSecrets, droppedKeys }

  for (const [key, value] of Object.entries(rawEnv)) {
    const safeKey = validateSafeEnvVar(key)
    if (!safeKey.ok) {
      droppedKeys.push(key)
      continue
    }
    const envKey = safeKey.data
    const looksSecret =
      CREDENTIAL_KEY_PATTERN.test(envKey) ||
      CREDENTIAL_VAL_PATTERN.test(value) ||
      /\$\{[^}]*(?:key|token|secret|pass|auth)[^}]*\}/i.test(value)
    if (looksSecret) {
      quarantinedSecrets.push(envKey)
      continue
    }
    if (validatePlainEnv({ [envKey]: value }).ok) {
      plainEnv[envKey] = value
    } else {
      quarantinedSecrets.push(envKey)
    }
  }

  return { plainEnv, quarantinedSecrets, droppedKeys }
}

function splitHeaderEntries(rawHeaders?: Record<string, string>): SplitHeaderResult {
  const plainHeaders: Record<string, string> = {}
  const quarantinedSecrets: string[] = []
  const droppedKeys: string[] = []
  if (!rawHeaders) return { plainHeaders, quarantinedSecrets, droppedKeys }

  for (const [key, value] of Object.entries(rawHeaders)) {
    const safeKey = validateSafeHeaderName(key)
    if (!safeKey.ok) {
      droppedKeys.push(key)
      continue
    }
    const headerKey = safeKey.data
    const looksSecret =
      CREDENTIAL_KEY_PATTERN.test(headerKey) ||
      CREDENTIAL_VAL_PATTERN.test(value) ||
      /\$\{[^}]*(?:key|token|secret|pass|auth)[^}]*\}/i.test(value)
    if (looksSecret) {
      quarantinedSecrets.push(headerKey)
      continue
    }
    if (validatePlainHeaders({ [headerKey]: value }).ok) {
      plainHeaders[headerKey] = value
    } else {
      quarantinedSecrets.push(headerKey)
    }
  }

  return { plainHeaders, quarantinedSecrets, droppedKeys }
}

function buildCandidate(name: string, entry: RawServerEntry): ImportedServerCandidate {
  const trimmedName = (name.trim() || entry.name?.trim() || 'Imported server').slice(0, 64)
  const description = entry.description?.trim().slice(0, 256)
  const url = entry.url?.trim() ?? ''
  const command = entry.command?.trim() ?? ''

  if (url && !command) {
    const { plainHeaders, quarantinedSecrets, droppedKeys } = splitHeaderEntries(entry.headers)
    const candidate: McpServer = {
      id: crypto.randomUUID(),
      name: trimmedName,
      enabled: false,
      allowedTools: [],
      transport: 'http',
      url
    }
    if (description) candidate.description = description
    if (Object.keys(plainHeaders).length > 0) candidate.headers = plainHeaders

    const parsed = validateMcpServer(candidate)
    if (!parsed.ok) {
      throw new Error(`${trimmedName}: ${parsed.error}`)
    }
    return { server: parsed.data, quarantinedSecrets, droppedKeys }
  }

  if (command) {
    const { plainEnv, quarantinedSecrets, droppedKeys } = splitEnvEntries(entry.env)
    const args = (entry.args ?? []).map((item) => String(item))
    const candidate: McpServer = {
      id: crypto.randomUUID(),
      name: trimmedName,
      enabled: false,
      allowedTools: [],
      transport: 'stdio',
      command,
      args
    }
    if (description) candidate.description = description
    if (Object.keys(plainEnv).length > 0) candidate.env = plainEnv

    const parsed = validateMcpServer(candidate)
    if (!parsed.ok) {
      throw new Error(`${trimmedName}: ${parsed.error}`)
    }
    return { server: parsed.data, quarantinedSecrets, droppedKeys }
  }

  throw new Error(
    `${trimmedName}: Provide either a server URL or a command executable in the configuration.`
  )
}

/**
 * Parses Claude Desktop (`mcpServers`), VS Code (`servers`), or bare single-server JSON configs.
 * Preserves safe non-secret `env`/`headers` and quarantines credential-like keys so plaintext
 * secrets are never imported into server drafts.
 */
function parseImportedServers(text: string): ImportedServerCandidate[] {
  let raw: JsonValue
  try {
    // SAFETY: JSON.parse returns a valid JSON value (primitive, array, or plain object) or throws SyntaxError.
    raw = JSON.parse(text) as JsonValue
  } catch {
    throw new Error('Invalid JSON. Check the quotes, commas, and brackets.')
  }

  const wrapped = parseWrappedServers(raw)
  if (wrapped) {
    const entries = Object.entries(wrapped)
    if (entries.length === 0 || entries.length > MAX_MCP_SERVERS) {
      throw new Error(`Paste between 1 and ${MAX_MCP_SERVERS} server definitions at a time.`)
    }
    return entries.map(([name, entry]) => buildCandidate(name, entry))
  }

  const bare = parseRawServerEntry(raw)
  if (bare && (bare.url?.trim() || bare.command?.trim())) {
    const fallbackName = bare.name?.trim() || 'Imported server'
    return [buildCandidate(fallbackName, bare)]
  }

  throw new Error(
    'Paste a Claude Desktop ("mcpServers"), VS Code ("servers"), or single server JSON object with a URL or command.'
  )
}

export { type ImportedServerCandidate, parseImportedServers }
