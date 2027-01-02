import { BUILTIN_MCP_PRESETS } from '@shared/data/mcp-presets'
import {
  type McpAvailableRuntimes,
  type McpMarketplaceRequest,
  McpMarketplaceRequestSchema,
  type McpMarketplaceResponse,
  McpMarketplaceResponseSchema,
  type McpMarketplaceServer
} from '@shared/ipc/schemas/mcp'
import { detectAvailableRuntimes } from './runtimes'
import { mergeWithBuiltins, RawRegistryRootSchema, sanitizeOnlineServers } from './sanitize'

const MCP_REGISTRY_URL = 'https://ravitemer.github.io/mcp-registry/registry.json'
const MARKETPLACE_CACHE_TTL_MS = 10 * 60_000
const MARKETPLACE_FETCH_TIMEOUT_MS = 5_000
const MARKETPLACE_MAX_BYTES = 2 * 1024 * 1024

type McpMarketplaceServiceOptions = {
  readonly registryUrl?: string
  readonly fetchTimeoutMs?: number
  readonly cacheTtlMs?: number
  readonly maxBytes?: number
  readonly now?: () => number
  readonly detectRuntimes?: () => Promise<McpAvailableRuntimes>
}

type CachedOnlineRegistry = {
  readonly servers: readonly McpMarketplaceServer[]
  readonly fetchedAt: string
  readonly storedAtMs: number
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

export type { McpMarketplaceServiceOptions }
export { McpMarketplaceService }
