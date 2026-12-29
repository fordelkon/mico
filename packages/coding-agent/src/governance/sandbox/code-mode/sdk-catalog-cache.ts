import { createHash } from 'node:crypto'
import type { JsonObject } from '@mico/ai-providers'
import type { CodeModeLoadout } from '@mico/protocol'

import type { CodeModeToolDescriptor } from '../../../ports/code-mode'
import {
  createHybridBm25Index,
  type HybridBm25Document,
  type PreparedBm25Index
} from '../../../search/hybrid-bm25'
import {
  type AgentSdkOptions,
  agentOptionsKey,
  bindCodeModeDescriptors,
  buildSyntheticSdkDescriptors,
  type CodeModePromptSummary,
  codeModeToolPath,
  type GenerateCodeModeSdkOptions,
  type GeneratedCodeModeSdk,
  generateCodeModeSdk,
  type RenderCompactSignatureOptions,
  renderCodeModePromptSummary,
  renderCompactToolSignature
} from './sdk-generator'
import type { CodeModeAgentOp, CodeModeSdkBindingManifest } from './types'
import { CodeModeWorkerManifestSchema, type CodeModeWorkerManifest } from './worker-protocol'

const MAX_CACHED_SDK_CATALOGS = 16
const AGENT_OPS_ALL: readonly CodeModeAgentOp[] = ['spawn', 'send', 'wait', 'stop', 'list']

const schemaReferenceIds = new WeakMap<JsonObject, number>()
let nextSchemaReferenceId = 1

const projectedWorkerManifestCache = new WeakMap<
  CodeModeSdkBindingManifest | CodeModeWorkerManifest,
  CodeModeWorkerManifest
>()
const preValidatedWorkerManifests = new WeakSet<CodeModeWorkerManifest>()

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
  readonly bm25Index: PreparedBm25Index<CodeModeToolDescriptor>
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
  if (includeAgents === true) return AGENT_OPS_ALL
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

function toBm25DescriptorDocument(
  descriptor: CodeModeToolDescriptor
): HybridBm25Document<CodeModeToolDescriptor> {
  return {
    item: descriptor,
    id: codeModeToolPath(descriptor),
    name: descriptor.mcp?.toolName ?? descriptor.name,
    identifiers: [
      descriptor.namespace,
      descriptor.method,
      descriptor.mcp?.serverName,
      descriptor.mcp?.serverSlug,
      descriptor.name
    ],
    description: descriptor.description
  }
}

/**
 * Projects a `CodeModeSdkBindingManifest` into a routing-only `CodeModeWorkerManifest`
 * without evaluating lazy `.inputTs`/`.outputTs` getters, caching the validated projection
 * via `WeakMap` so repeat executions and approval-replay epochs skip Zod re-parsing.
 */
function projectValidatedWorkerManifest(
  manifest: CodeModeSdkBindingManifest | CodeModeWorkerManifest
): CodeModeWorkerManifest | null {
  if (isPreValidatedWorkerManifest(manifest)) {
    return manifest
  }
  const cached = projectedWorkerManifestCache.get(manifest)
  if (cached !== undefined) return cached
  const parsed = CodeModeWorkerManifestSchema.safeParse(manifest)
  if (!parsed.success) return null
  const frozen = Object.freeze(parsed.data)
  projectedWorkerManifestCache.set(manifest, frozen)
  preValidatedWorkerManifests.add(frozen)
  return frozen
}

function isPreValidatedWorkerManifest(
  manifest: CodeModeSdkBindingManifest | CodeModeWorkerManifest
): manifest is CodeModeWorkerManifest {
  // SAFETY: WeakSet.prototype.has accepts any object reference without mutating or narrowing unsafely; only frozen CodeModeWorkerManifest instances are added to preValidatedWorkerManifests.
  return (
    preValidatedWorkerManifests as WeakSet<CodeModeSdkBindingManifest | CodeModeWorkerManifest>
  ).has(manifest)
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
  const sdk = generateCodeModeSdk(boundDescriptors, sdkOptions)
  const workerManifest =
    projectValidatedWorkerManifest(sdk.manifest) ??
    Object.freeze({
      version: 1 as const,
      tools: [],
      mcpServers: [],
      agents: [],
      store: [],
      discovery: []
    })
  preValidatedWorkerManifests.add(workerManifest)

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

  let lazyBm25Index: PreparedBm25Index<CodeModeToolDescriptor> | undefined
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
    get bm25Index() {
      lazyBm25Index ??= createHybridBm25Index(discoveryCatalog.map(toBm25DescriptorDocument))
      return lazyBm25Index
    },
    getPromptSummary(loadout: CodeModeLoadout): CodeModePromptSummary {
      const hit = promptSummaries.get(loadout)
      if (hit !== undefined) return hit
      const rendered = renderCodeModePromptSummary(boundDescriptors, {
        loadout,
        includeStore,
        includeAgents: agentOps,
        managedDelegation: agentOptions.managedDelegation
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
  clearCodeModeCatalogCache,
  getCodeModeCatalogCacheStats,
  isPreValidatedWorkerManifest,
  projectValidatedWorkerManifest,
  resolvePreparedCodeModeCatalog,
  toBm25DescriptorDocument,
  type CatalogCacheStats,
  type PreparedCodeModeCatalog,
  type PreparedCodeModeCatalogOptions
}
