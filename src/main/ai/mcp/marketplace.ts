import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { BUILTIN_MCP_PRESETS } from '@shared/data/mcp-presets'
import {
  type McpAvailableRuntimes,
  type McpMarketplaceMethod,
  type McpMarketplaceParam,
  type McpMarketplaceRequest,
  McpMarketplaceRequestSchema,
  type McpMarketplaceResponse,
  McpMarketplaceResponseSchema,
  type McpMarketplaceServer,
  McpMarketplaceServerSchema,
  McpPlainEnvSchema,
  McpPlainHeadersSchema,
  type McpRuntimeName,
  McpSafeEnvVarSchema,
  McpSafeHeaderNameSchema,
  isEndpoint,
  isExecutable
} from '@shared/ipc/schemas/mcp'
import * as z from 'zod'

const MCP_REGISTRY_URL = 'https://ravitemer.github.io/mcp-registry/registry.json'
const MARKETPLACE_CACHE_TTL_MS = 10 * 60_000
const MARKETPLACE_FETCH_TIMEOUT_MS = 5_000
const MARKETPLACE_MAX_BYTES = 2 * 1024 * 1024
const MAX_MERGED_SERVERS = 500
const RUNTIME_NAMES: readonly McpRuntimeName[] = ['npx', 'uvx', 'docker', 'node', 'python3']
const MACOS_EXTRA_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin']
const CREDENTIAL_KEY_PATTERN =
  /(?:api[_-]?key|token|secret|password|authorization|auth|cookie|private[_-]?key|credential)/i
const CREDENTIAL_VAL_PATTERN =
  /(?:bearer\s+\S|basic\s+\S|sk-ant-|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/i

const RawRegistryConfigSchema = z.object({
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  transport: z.string().optional()
})

const RawRegistryParamSchema = z.object({
  key: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  placeholder: z.string().optional(),
  default: z.string().optional(),
  defaultValue: z.string().optional(),
  required: z.boolean().optional(),
  secret: z.boolean().optional(),
  kind: z.enum(['text', 'path', 'url', 'secret']).optional(),
  envVar: z.string().optional(),
  headerName: z.string().optional(),
  headerPrefix: z.enum(['', 'Bearer ', 'Basic ']).optional()
})

const RawRegistryMethodSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  transport: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  config: z.union([z.string(), RawRegistryConfigSchema]).optional(),
  prerequisites: z.array(z.string()).optional(),
  parameters: z.array(RawRegistryParamSchema).optional()
})

const RawRegistryServerSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
  url: z.string().optional(),
  verified: z.boolean().optional(),
  featured: z.boolean().optional(),
  installations: z.array(RawRegistryMethodSchema).optional()
})

const RawRegistryRootSchema = z.union([
  z.object({
    servers: z.array(RawRegistryServerSchema)
  }),
  z.array(RawRegistryServerSchema)
])

type DetectRuntimesOptions = {
  readonly envPath?: string
  readonly platform?: NodeJS.Platform
  readonly extraDirs?: readonly string[]
}

type McpMarketplaceServiceOptions = {
  readonly registryUrl?: string
  readonly fetchTimeoutMs?: number
  readonly cacheTtlMs?: number
  readonly maxBytes?: number
  readonly now?: () => number
  readonly detectRuntimes?: () => Promise<McpAvailableRuntimes>
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    await access(candidatePath, constants.X_OK)
    const info = await stat(candidatePath)
    return info.isFile()
  } catch {
    return false
  }
}

/**
 * Checks whether standard MCP runtimes (`npx`, `uvx`, `docker`, `node`, `python3`)
 * exist as executable files on `PATH` (plus common macOS Homebrew directories)
 * without spawning any child processes.
 */
async function detectAvailableRuntimes(
  options: DetectRuntimesOptions = {}
): Promise<McpAvailableRuntimes> {
  const platform = options.platform ?? process.platform
  const pathEnv = options.envPath ?? process.env.PATH ?? ''
  const pathDelimiter = platform === 'win32' ? ';' : delimiter
  const rawDirs = pathEnv
    .split(pathDelimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)

  const extraDirs =
    options.extraDirs !== undefined
      ? options.extraDirs
      : platform === 'darwin'
        ? MACOS_EXTRA_BIN_DIRS
        : []

  const searchDirs = [...new Set([...rawDirs, ...extraDirs])]
  const extensions = platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : ['']

  const checkRuntime = async (runtime: McpRuntimeName): Promise<boolean> => {
    for (const dir of searchDirs) {
      for (const ext of extensions) {
        if (await isExecutableFile(join(dir, `${runtime}${ext}`))) {
          return true
        }
      }
    }
    return false
  }

  const [npx, uvx, docker, node, python3] = await Promise.all(
    RUNTIME_NAMES.map((runtime) => checkRuntime(runtime))
  )

  return { npx, uvx, docker, node, python3 }
}

function sanitizeDocsUrl(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || !URL.canParse(trimmed)) return undefined
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  return parsed.toString()
}

function isTemplateEndpointValid(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0\s]/.test(trimmed)) return false
  const substituted = trimmed.replace(/\$\{[A-Za-z0-9_.-]+\}/g, 'example')
  return isEndpoint(substituted)
}

function extractPlaceholderKey(value: string): string | undefined {
  const match = /\$\{([A-Za-z0-9_.-]+)\}/.exec(value)
  return match?.[1]
}

function detectHeaderPrefix(value: string): '' | 'Bearer ' | 'Basic ' {
  if (/^Bearer\s+/i.test(value.trim())) return 'Bearer '
  if (/^Basic\s+/i.test(value.trim())) return 'Basic '
  return ''
}

function inferParamKind(
  key: string,
  name: string,
  explicitKind?: McpMarketplaceParam['kind'],
  isSecret?: boolean
): McpMarketplaceParam['kind'] {
  if (isSecret) return 'secret'
  if (explicitKind) return explicitKind
  const combined = `${key} ${name}`
  if (/(?:path|dir|directory|folder|file)/i.test(combined)) return 'path'
  if (/(?:url|uri|endpoint|host)/i.test(combined)) return 'url'
  return 'text'
}

function sanitizeMethod(
  raw: z.output<typeof RawRegistryMethodSchema>,
  index: number
): McpMarketplaceMethod | null {
  let configObj: z.output<typeof RawRegistryConfigSchema> | undefined
  if (raw.config !== undefined) {
    const rawConfigStr = z.string().safeParse(raw.config)
    if (rawConfigStr.success) {
      try {
        const parsed = RawRegistryConfigSchema.safeParse(JSON.parse(rawConfigStr.data))
        if (parsed.success) configObj = parsed.data
      } catch {
        return null
      }
    } else {
      const parsedObj = RawRegistryConfigSchema.safeParse(raw.config)
      if (parsedObj.success) configObj = parsedObj.data
    }
  }

  const command = (configObj?.command ?? raw.command ?? '').trim()
  const url = (configObj?.url ?? raw.url ?? '').trim()
  const rawArgs = configObj?.args ?? raw.args ?? []
  const rawEnv = configObj?.env ?? raw.env
  const rawHeaders = configObj?.headers ?? raw.headers

  const isStdio = command.length > 0 && raw.transport !== 'http'
  const isHttp = !isStdio && url.length > 0

  if (!isStdio && !isHttp) return null

  // Build mutable parameter map keyed by parameter key.
  const paramMap = new Map<string, McpMarketplaceParam>()
  for (const rawParam of raw.parameters ?? []) {
    const key = (rawParam.key ?? rawParam.name ?? '').trim().slice(0, 64)
    const name = (rawParam.name ?? rawParam.key ?? '').trim().slice(0, 128)
    if (!key || !name) continue
    const inferredSecret =
      rawParam.secret === true ||
      rawParam.kind === 'secret' ||
      CREDENTIAL_KEY_PATTERN.test(key) ||
      CREDENTIAL_KEY_PATTERN.test(name)
    const param: McpMarketplaceParam = {
      key,
      name,
      required: rawParam.required === true,
      secret: inferredSecret,
      kind: inferParamKind(key, name, rawParam.kind, inferredSecret)
    }
    if (rawParam.description?.trim()) param.description = rawParam.description.trim().slice(0, 512)
    if (rawParam.placeholder?.trim()) param.placeholder = rawParam.placeholder.trim().slice(0, 256)
    const defaultVal = rawParam.defaultValue ?? rawParam.default
    if (defaultVal !== undefined && defaultVal.length <= 512) param.defaultValue = defaultVal
    if (rawParam.envVar && McpSafeEnvVarSchema.safeParse(rawParam.envVar).success) {
      param.envVar = rawParam.envVar.trim()
    }
    if (rawParam.headerName && McpSafeHeaderNameSchema.safeParse(rawParam.headerName).success) {
      param.headerName = rawParam.headerName.trim()
    }
    if (rawParam.headerPrefix !== undefined) param.headerPrefix = rawParam.headerPrefix
    paramMap.set(key, param)
  }

  const methodName = (raw.name?.trim() || (isStdio ? command : 'Remote HTTP')).slice(0, 128)
  const methodId = (
    raw.id?.trim() ||
    methodName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') ||
    `method-${index + 1}`
  ).slice(0, 64)

  const prerequisites = (raw.prerequisites ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= 64)
    .slice(0, 16)

  if (isStdio) {
    if (!isExecutable(command)) return null
    if (rawArgs.length > 32) return null
    const sanitizedArgs: string[] = []
    for (const arg of rawArgs) {
      if (arg.length > 512 || /[\r\n\0]/.test(arg)) return null
      sanitizedArgs.push(arg)
    }

    const plainEnv: Record<string, string> = {}
    if (rawEnv) {
      for (const [rawKey, rawVal] of Object.entries(rawEnv)) {
        const safeKey = McpSafeEnvVarSchema.safeParse(rawKey)
        if (!safeKey.success) continue
        const envKey = safeKey.data
        const placeholderKey = extractPlaceholderKey(rawVal)
        const isCredential =
          CREDENTIAL_KEY_PATTERN.test(envKey) || CREDENTIAL_VAL_PATTERN.test(rawVal)

        if (placeholderKey) {
          const existing = paramMap.get(placeholderKey)
          if (existing) {
            existing.envVar = envKey
            if (isCredential) {
              existing.secret = true
              existing.kind = 'secret'
            }
          } else {
            paramMap.set(placeholderKey, {
              key: placeholderKey,
              name: envKey,
              required: true,
              secret: isCredential,
              kind: isCredential ? 'secret' : 'text',
              envVar: envKey
            })
          }
          continue
        }

        if (isCredential) {
          if (!paramMap.has(envKey)) {
            paramMap.set(envKey, {
              key: envKey,
              name: envKey,
              required: true,
              secret: true,
              kind: 'secret',
              envVar: envKey
            })
          }
          continue
        }

        if (McpPlainEnvSchema.safeParse({ [envKey]: rawVal }).success) {
          plainEnv[envKey] = rawVal
        }
      }
    }

    const method: McpMarketplaceMethod = {
      id: methodId,
      name: methodName,
      transport: 'stdio',
      command,
      args: sanitizedArgs,
      prerequisites:
        prerequisites.length > 0
          ? prerequisites
          : RUNTIME_NAMES.some((rt) => rt === command)
            ? [command]
            : [],
      parameters: [...paramMap.values()].slice(0, 32)
    }
    if (raw.description?.trim()) method.description = raw.description.trim().slice(0, 512)
    if (Object.keys(plainEnv).length > 0) method.env = plainEnv
    return method
  }

  // Remote HTTP method
  if (!isTemplateEndpointValid(url)) return null

  const plainHeaders: Record<string, string> = {}
  if (rawHeaders) {
    for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
      const safeKey = McpSafeHeaderNameSchema.safeParse(rawKey)
      if (!safeKey.success) continue
      const headerKey = safeKey.data
      const placeholderKey = extractPlaceholderKey(rawVal)
      const isCredential =
        CREDENTIAL_KEY_PATTERN.test(headerKey) || CREDENTIAL_VAL_PATTERN.test(rawVal)

      if (placeholderKey) {
        const prefix = detectHeaderPrefix(rawVal)
        const existing = paramMap.get(placeholderKey)
        if (existing) {
          existing.headerName = headerKey
          existing.headerPrefix = prefix
          if (isCredential) {
            existing.secret = true
            existing.kind = 'secret'
          }
        } else {
          paramMap.set(placeholderKey, {
            key: placeholderKey,
            name: headerKey,
            required: true,
            secret: isCredential,
            kind: isCredential ? 'secret' : 'text',
            headerName: headerKey,
            headerPrefix: prefix
          })
        }
        continue
      }

      if (isCredential) {
        if (!paramMap.has(headerKey)) {
          paramMap.set(headerKey, {
            key: headerKey,
            name: headerKey,
            required: true,
            secret: true,
            kind: 'secret',
            headerName: headerKey,
            headerPrefix: detectHeaderPrefix(rawVal)
          })
        }
        continue
      }

      if (McpPlainHeadersSchema.safeParse({ [headerKey]: rawVal }).success) {
        plainHeaders[headerKey] = rawVal
      }
    }
  }

  const method: McpMarketplaceMethod = {
    id: methodId,
    name: methodName,
    transport: 'http',
    url,
    prerequisites,
    parameters: [...paramMap.values()].slice(0, 32)
  }
  if (raw.description?.trim()) method.description = raw.description.trim().slice(0, 512)
  if (Object.keys(plainHeaders).length > 0) method.headers = plainHeaders
  return method
}

function sanitizeOnlineServers(
  rawServers: readonly z.output<typeof RawRegistryServerSchema>[]
): McpMarketplaceServer[] {
  const sanitized: McpMarketplaceServer[] = []
  for (const raw of rawServers) {
    const name = raw.name?.trim().slice(0, 128) ?? ''
    const id = (
      raw.id?.trim() ||
      name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
    ).slice(0, 128)
    if (!id || !name) continue

    const installations: McpMarketplaceMethod[] = []
    for (const [index, rawMethod] of (raw.installations ?? []).entries()) {
      const cleaned = sanitizeMethod(rawMethod, index)
      if (cleaned) installations.push(cleaned)
      if (installations.length >= 8) break
    }
    if (installations.length === 0) continue

    const tags = [
      ...new Set(
        (raw.tags ?? [])
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0 && tag.length <= 64)
      )
    ].slice(0, 16)

    const candidate: McpMarketplaceServer = {
      id,
      name,
      description: (raw.description?.trim() ?? '').slice(0, 1024),
      author: (raw.author?.trim() || 'Community').slice(0, 128),
      category: (raw.category?.trim() || 'Other').slice(0, 64),
      tags,
      verified: raw.verified === true,
      featured: raw.featured === true,
      installations
    }
    const docsUrl = sanitizeDocsUrl(raw.url)
    if (docsUrl) candidate.url = docsUrl

    const parsed = McpMarketplaceServerSchema.safeParse(candidate)
    if (parsed.success) sanitized.push(parsed.data)
  }
  return sanitized
}

function mergeWithBuiltins(onlineServers: readonly McpMarketplaceServer[]): McpMarketplaceServer[] {
  const merged: McpMarketplaceServer[] = [...BUILTIN_MCP_PRESETS]
  const seenIds = new Set(BUILTIN_MCP_PRESETS.map((server) => server.id.toLowerCase()))
  const seenNames = new Set(BUILTIN_MCP_PRESETS.map((server) => server.name.toLowerCase()))

  for (const server of onlineServers) {
    if (merged.length >= MAX_MERGED_SERVERS) break
    const lowerId = server.id.toLowerCase()
    const lowerName = server.name.toLowerCase()
    if (seenIds.has(lowerId) || seenNames.has(lowerName)) continue
    seenIds.add(lowerId)
    seenNames.add(lowerName)
    merged.push(server)
  }
  return merged
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error('Marketplace registry exceeded size limit.')
    }
  }
  if (!response.body) {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Marketplace registry exceeded size limit.')
    }
    return text
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Marketplace registry exceeded size limit.')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(combined)
}

type CachedOnlineRegistry = {
  readonly servers: readonly McpMarketplaceServer[]
  readonly fetchedAt: string
  readonly storedAtMs: number
}

class McpMarketplaceService {
  readonly #registryUrl: string
  readonly #fetchTimeoutMs: number
  readonly #cacheTtlMs: number
  readonly #maxBytes: number
  readonly #now: () => number
  readonly #detectRuntimes: () => Promise<McpAvailableRuntimes>
  #cache?: CachedOnlineRegistry

  constructor(options: McpMarketplaceServiceOptions = {}) {
    this.#registryUrl = options.registryUrl ?? MCP_REGISTRY_URL
    this.#fetchTimeoutMs = options.fetchTimeoutMs ?? MARKETPLACE_FETCH_TIMEOUT_MS
    this.#cacheTtlMs = options.cacheTtlMs ?? MARKETPLACE_CACHE_TTL_MS
    this.#maxBytes = options.maxBytes ?? MARKETPLACE_MAX_BYTES
    this.#now = options.now ?? Date.now
    this.#detectRuntimes = options.detectRuntimes ?? (() => detectAvailableRuntimes())
  }

  async fetch(request?: McpMarketplaceRequest): Promise<McpMarketplaceResponse> {
    const parsedRequest = McpMarketplaceRequestSchema.parse(request)
    const availableRuntimes = await this.#detectRuntimes()
    const nowMs = this.#now()

    if (parsedRequest?.includeOnline === false) {
      return McpMarketplaceResponseSchema.parse({
        servers: [...BUILTIN_MCP_PRESETS],
        source: 'builtin',
        fetchedAt: new Date(nowMs).toISOString(),
        availableRuntimes
      })
    }

    if (
      !parsedRequest?.refresh &&
      this.#cache &&
      nowMs - this.#cache.storedAtMs < this.#cacheTtlMs
    ) {
      return McpMarketplaceResponseSchema.parse({
        servers: [...this.#cache.servers],
        source: 'online',
        fetchedAt: this.#cache.fetchedAt,
        availableRuntimes
      })
    }

    try {
      const response = await fetch(this.#registryUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mico-Desktop'
        },
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(this.#fetchTimeoutMs)
      })
      if (!response.ok) {
        throw new Error(`Registry HTTP status ${response.status}`)
      }
      const rawText = await readBoundedText(response, this.#maxBytes)
      const parsedRoot = RawRegistryRootSchema.safeParse(JSON.parse(rawText))
      if (!parsedRoot.success) {
        throw new Error('Malformed marketplace registry payload.')
      }
      const rawServers = Array.isArray(parsedRoot.data) ? parsedRoot.data : parsedRoot.data.servers
      const sanitizedOnline = sanitizeOnlineServers(rawServers)
      const merged = mergeWithBuiltins(sanitizedOnline)
      const fetchedAt = new Date(this.#now()).toISOString()

      this.#cache = {
        servers: merged,
        fetchedAt,
        storedAtMs: this.#now()
      }

      return McpMarketplaceResponseSchema.parse({
        servers: merged,
        source: 'online',
        fetchedAt,
        availableRuntimes
      })
    } catch {
      return McpMarketplaceResponseSchema.parse({
        servers: [...BUILTIN_MCP_PRESETS],
        source: 'builtin',
        fetchedAt: new Date(this.#now()).toISOString(),
        warning: 'Online registry unavailable; showing built-in presets.',
        availableRuntimes
      })
    }
  }
}

const defaultMarketplaceService = new McpMarketplaceService()

function fetchMcpMarketplace(options?: McpMarketplaceRequest): Promise<McpMarketplaceResponse> {
  return defaultMarketplaceService.fetch(options)
}

export {
  MARKETPLACE_CACHE_TTL_MS,
  MARKETPLACE_FETCH_TIMEOUT_MS,
  MARKETPLACE_MAX_BYTES,
  MCP_REGISTRY_URL,
  McpMarketplaceService,
  detectAvailableRuntimes,
  fetchMcpMarketplace,
  type DetectRuntimesOptions,
  type McpMarketplaceServiceOptions
}
