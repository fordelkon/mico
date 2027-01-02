import { createHash } from 'node:crypto'
import type { JsonObject } from '@mico/ai-providers'
import type { CodeModeLoadout } from '@mico/protocol'

import {
  type CodeModeWorkerManifest,
  EMPTY_WORKER_MANIFEST,
  projectValidatedWorkerManifest
} from '../contracts/manifest'
import { AGENT_OPS, type CodeModeAgentOp } from '../contracts/rpc'
import type { CodeModeToolDescriptor } from '../ports/descriptor'
import { type AgentSdkOptions, agentOptionsKey, buildSyntheticSdkDescriptors } from './builtins'
import { bindCodeModeDescriptors } from './descriptors'
import {
  type CodeModePromptSummary,
  type GenerateCodeModeSdkOptions,
  type GeneratedCodeModeSdk,
  generateBoundCodeModeSdk,
  type RenderCompactSignatureOptions,
  renderBoundCodeModePromptSummary,
  renderCompactToolSignature
} from './render'

const MAX_CACHED_SDK_CATALOGS = 16

const schemaReferenceIds = new WeakMap<JsonObject, number>()
let nextSchemaReferenceId = 1

interface PreparedCodeModeCatalogOptions extends AgentSdkOptions {
  readonly includeAgents?: boolean | readonly CodeModeAgentOp[]
  readonly includeStore?: boolean
  readonly includeDiscovery?: boolean
}

interface PreparedCodeModeCatalog {
  readonly agentOptions: AgentSdkOptions
  readonly revision: number
  readonly catalogKey: string
  readonly descriptors: readonly CodeModeToolDescriptor[]
  readonly syntheticDescriptors: readonly CodeModeToolDescriptor[]
  readonly discoveryCatalog: readonly CodeModeToolDescriptor[]
  readonly sdk: GeneratedCodeModeSdk
  readonly workerManifest: CodeModeWorkerManifest
  getPromptSummary(loadout: CodeModeLoadout): CodeModePromptSummary
  getCompactSignature(
    descriptor: CodeModeToolDescriptor,
    options?: RenderCompactSignatureOptions
  ): string
}

type CatalogCacheStats = {
  readonly size: number
  readonly hits: number
  readonly misses: number
  readonly latestRevision: number
}

const catalogLruCache = new Map<string, PreparedCodeModeCatalog>()
let catalogHits = 0
let catalogMisses = 0
let monotonicCatalogRevision = 0

function getSchemaIdentityToken(schema: JsonObject | undefined): string {
  if (schema === undefined) return 'none'
  let id = schemaReferenceIds.get(schema)
  if (id === undefined) {
    id = nextSchemaReferenceId
    nextSchemaReferenceId += 1
    schemaReferenceIds.set(schema, id)
  }
  return `ref:${id}`
}

function normalizeAgentOpsList(
  includeAgents: boolean | readonly CodeModeAgentOp[] | undefined
): readonly CodeModeAgentOp[] {
  if (includeAgents === true) return AGENT_OPS
  if (!includeAgents || includeAgents.length === 0) return []
  return includeAgents
}

function computeCatalogCacheKey(
  rawDescriptors: readonly CodeModeToolDescriptor[],
  options: PreparedCodeModeCatalogOptions
): string {
  const agentOps = normalizeAgentOpsList(options.includeAgents)
  const includeStore = options.includeStore !== false
  const includeDiscovery = options.includeDiscovery !== false

  const hash = createHash('sha256')
  hash.update(
    `v1|store:${includeStore ? '1' : '0'}|disc:${includeDiscovery ? '1' : '0'}|policy:${agentOptionsKey(options)}|agents:${agentOps.join(',')}\n`
  )
  for (const desc of rawDescriptors) {
    if (desc.hidden === true || desc.name === 'RunCode') continue
    // Prefer MCP schemaDigest when provided so cloned MCP snapshots with identical schemas share revisions,
    // while avoiding eager reads of inputSchema.properties on lazy host descriptors.
    const inputId = desc.mcp?.schemaDigest
      ? `digest:${desc.mcp.schemaDigest}`
      : getSchemaIdentityToken(desc.inputSchema)
    const outputId = getSchemaIdentityToken(desc.outputSchema)
    hash.update(
      `${desc.namespace}|${desc.name}|${desc.method}|${desc.description}|${desc.readOnly ?? ''}|${desc.idempotent ?? ''}|${desc.destructive ?? ''}|${desc.openWorld ?? ''}|${desc.mcp?.serverId ?? ''}|${desc.mcp?.serverName ?? ''}|${desc.mcp?.serverSlug ?? ''}|${desc.mcp?.toolName ?? ''}|${inputId}|${outputId}\n`
    )
  }
  return hash.digest('hex')
}

/**
 * Resolves a memoized `PreparedCodeModeCatalog` keyed by active tool descriptors,
 * schema identities/MCP digests, and SDK options (modeled on Codex `shared_catalog.rs`).
 */
function resolvePreparedCodeModeCatalog(
  rawDescriptors: readonly CodeModeToolDescriptor[],
  options: PreparedCodeModeCatalogOptions = {}
): PreparedCodeModeCatalog {
  const catalogKey = computeCatalogCacheKey(rawDescriptors, options)
  const existing = catalogLruCache.get(catalogKey)
  if (existing !== undefined) {
    catalogHits += 1
    catalogLruCache.delete(catalogKey)
    catalogLruCache.set(catalogKey, existing)
    return existing
  }

  catalogMisses += 1
  monotonicCatalogRevision += 1
  const revision = monotonicCatalogRevision

  const visibleRaw = rawDescriptors.filter(
    (descriptor) => descriptor.hidden !== true && descriptor.name !== 'RunCode'
  )
  const boundDescriptors = Object.freeze(bindCodeModeDescriptors(visibleRaw))
  const agentOps = normalizeAgentOpsList(options.includeAgents)
  const includeStore = options.includeStore !== false
  const includeDiscovery = options.includeDiscovery !== false
  const agentOptions: AgentSdkOptions = Object.freeze({
    managedDelegation: options.managedDelegation === true,
    foregroundOnly: options.foregroundOnly === true,
    coordination: options.coordination !== false
  })

  const sdkOptions: GenerateCodeModeSdkOptions = {
    includeAgents: agentOps,
    ...agentOptions,
    includeStore,
    includeDiscovery
  }
  const sdk = generateBoundCodeModeSdk(boundDescriptors, sdkOptions)
  const workerManifest = projectValidatedWorkerManifest(sdk.manifest) ?? EMPTY_WORKER_MANIFEST

  // Discovery should show the host's batch contract, including the permissions
  // and sharing fields available inside agents[]. The SDK also accepts a single task.
  const spawn = boundDescriptors.find((tool) => tool.name === 'SpawnAgent' && !tool.mcp)
  const syntheticDescriptors = Object.freeze(
    buildSyntheticSdkDescriptors(sdkOptions).map((descriptor) =>
      spawn && descriptor.name === 'agents.spawn'
        ? { ...descriptor, inputSchema: spawn.inputSchema }
        : descriptor
    )
  )
  const discoveryCatalog: readonly CodeModeToolDescriptor[] = Object.freeze([
    ...boundDescriptors,
    ...syntheticDescriptors
  ])

  const promptSummaries = new Map<CodeModeLoadout, CodeModePromptSummary>()
  const compactSignatureCache = new WeakMap<CodeModeToolDescriptor, Map<string, string>>()

  const prepared: PreparedCodeModeCatalog = {
    agentOptions,
    revision,
    catalogKey,
    descriptors: boundDescriptors,
    syntheticDescriptors,
    discoveryCatalog,
    sdk,
    workerManifest,
    getPromptSummary(loadout: CodeModeLoadout): CodeModePromptSummary {
      const hit = promptSummaries.get(loadout)
      if (hit !== undefined) return hit
      const rendered = renderBoundCodeModePromptSummary(boundDescriptors, {
        loadout,
        includeStore,
        includeAgents: agentOps
      })
      promptSummaries.set(loadout, rendered)
      return rendered
    },
    getCompactSignature(
      descriptor: CodeModeToolDescriptor,
      sigOptions?: RenderCompactSignatureOptions
    ): string {
      const effective = { ...agentOptions, ...sigOptions }
      const key = `${agentOptionsKey(effective)}:${effective.maxInputChars ?? 280}:${effective.maxOutputChars ?? 160}`
      let perDesc = compactSignatureCache.get(descriptor)
      if (!perDesc) {
        perDesc = new Map<string, string>()
        compactSignatureCache.set(descriptor, perDesc)
      }
      const cachedSig = perDesc.get(key)
      if (cachedSig !== undefined) return cachedSig
      const computed = renderCompactToolSignature(descriptor, effective)
      perDesc.set(key, computed)
      return computed
    }
  }

  catalogLruCache.set(catalogKey, prepared)
  while (catalogLruCache.size > MAX_CACHED_SDK_CATALOGS) {
    const oldestKey = catalogLruCache.keys().next().value
    if (oldestKey === undefined) break
    catalogLruCache.delete(oldestKey)
  }
  return prepared
}

function getCodeModeCatalogCacheStats(): CatalogCacheStats {
  return {
    size: catalogLruCache.size,
    hits: catalogHits,
    misses: catalogMisses,
    latestRevision: monotonicCatalogRevision
  }
}

function clearCodeModeCatalogCache(): void {
  catalogLruCache.clear()
  catalogHits = 0
  catalogMisses = 0
}

export {
  type CatalogCacheStats,
  clearCodeModeCatalogCache,
  getCodeModeCatalogCacheStats,
  type PreparedCodeModeCatalog,
  type PreparedCodeModeCatalogOptions,
  resolvePreparedCodeModeCatalog
}
