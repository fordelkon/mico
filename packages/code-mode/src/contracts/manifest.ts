import * as z from 'zod'

import {
  AGENT_OPS,
  type CodeModeAgentOp,
  type CodeModeDiscoverOp,
  type CodeModeStoreOp,
  DISCOVERY_OPS,
  STORE_OPS
} from './rpc'

type CodeModeToolMethodBinding = {
  readonly namespace: 'tools'
  readonly method: string
  readonly toolName: string
  readonly description: string
  readonly inputTs: string
  readonly outputTs: string
  readonly requiredArgs: boolean
  readonly readOnly?: boolean
  readonly openWorld?: boolean
}

type CodeModeMcpMethodBinding = {
  readonly namespace: 'mcp'
  readonly serverSlug: string
  readonly serverId: string
  readonly serverName: string
  readonly method: string
  readonly toolName: string
  readonly callToolName: string
  readonly description: string
  readonly inputTs: string
  readonly outputTs: string
  readonly requiredArgs: boolean
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly idempotent?: boolean
  readonly openWorld?: boolean
}

type CodeModeMcpServerBinding = {
  readonly serverSlug: string
  readonly serverId: string
  readonly serverName: string
  readonly methods: readonly CodeModeMcpMethodBinding[]
}

/**
 * Full JSON-serializable host manifest, including on-demand type information.
 * QuickJS workers receive only the routing fields needed to install these bindings.
 */
type CodeModeSdkBindingManifest = {
  readonly version: 1
  readonly tools: readonly CodeModeToolMethodBinding[]
  readonly mcpServers: readonly CodeModeMcpServerBinding[]
  readonly agents: readonly CodeModeAgentOp[]
  readonly store: readonly CodeModeStoreOp[]
  readonly discovery: readonly CodeModeDiscoverOp[]
}

// Project the host's full manifest before postMessage, then validate it again at worker ingress.
// Only RPC routing fields cross the boundary. Documentation and policy stay on the host.
const CodeModeWorkerManifestSchema = z.object({
  version: z.literal(1),
  tools: z.array(z.object({ method: z.string().min(1), toolName: z.string().min(1) })),
  mcpServers: z.array(
    z.object({
      serverSlug: z.string().min(1),
      methods: z.array(
        z.object({
          serverId: z.string().min(1),
          method: z.string().min(1),
          toolName: z.string().min(1),
          callToolName: z.string().min(1)
        })
      )
    })
  ),
  agents: z.array(z.enum(AGENT_OPS)),
  store: z.array(z.enum(STORE_OPS)),
  discovery: z.array(z.enum(DISCOVERY_OPS))
})

type CodeModeWorkerManifest = z.infer<typeof CodeModeWorkerManifestSchema>

const EMPTY_SDK_MANIFEST: CodeModeSdkBindingManifest = Object.freeze({
  version: 1,
  tools: Object.freeze([]),
  mcpServers: Object.freeze([]),
  agents: Object.freeze([]),
  store: Object.freeze([]),
  discovery: Object.freeze([])
})

const EMPTY_WORKER_MANIFEST: CodeModeWorkerManifest = Object.freeze({
  version: 1,
  tools: [],
  mcpServers: [],
  agents: [],
  store: [],
  discovery: []
})

const projectedWorkerManifestCache = new WeakMap<
  CodeModeSdkBindingManifest | CodeModeWorkerManifest,
  CodeModeWorkerManifest
>()
const preValidatedWorkerManifests = new WeakSet<
  CodeModeSdkBindingManifest | CodeModeWorkerManifest
>()

preValidatedWorkerManifests.add(EMPTY_WORKER_MANIFEST)
projectedWorkerManifestCache.set(EMPTY_SDK_MANIFEST, EMPTY_WORKER_MANIFEST)

function isPreValidatedWorkerManifest(
  manifest: CodeModeSdkBindingManifest | CodeModeWorkerManifest
): manifest is CodeModeWorkerManifest {
  return preValidatedWorkerManifests.has(manifest)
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

export {
  type CodeModeMcpMethodBinding,
  type CodeModeMcpServerBinding,
  type CodeModeSdkBindingManifest,
  type CodeModeToolMethodBinding,
  type CodeModeWorkerManifest,
  CodeModeWorkerManifestSchema,
  EMPTY_SDK_MANIFEST,
  EMPTY_WORKER_MANIFEST,
  isPreValidatedWorkerManifest,
  projectValidatedWorkerManifest
}
