import { randomUUID } from 'node:crypto'
import {
  addProviderUsage,
  createChildTelemetryContext,
  emptyAggregatedUsage,
  runModelLoop,
  StepLimitError,
  type AggregatedUsage,
  type TelemetryContext,
  type ToolBatchRequest,
  type ToolCall,
  type ToolExecution
} from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ChatProviderTool,
  JsonObject,
  JsonValue,
  ProviderStreamPart,
  ThinkingSelection
} from '@mico/ai-providers'
import * as z from 'zod'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import { splitsPair, TurnObservations } from '../context/observations'
import { prepareTurnInput } from '../context/provider-input'
import type { McpToolAnnotations } from '../contracts/mcp'
import type { PermissionMode } from '../contracts/permissions'
import {
  attenuatePermissionMode,
  BUILTIN_SUBAGENT_PROFILES,
  canDelegateAtDepth,
  DelegateTaskInputSchema,
  formatSubagentProgress,
  intersectAllowedTools,
  MAX_DELEGATION_DEPTH,
  MAX_RESUMABLE_WORKERS,
  resolveEffectiveMaxDelegationDepth,
  SUBAGENT_PREVIEW_CHARS,
  SUBAGENT_SPILL_BYTES,
  type DelegateTaskResult,
  type SubagentContextMode,
  type SubagentDelegationCapability,
  type SubagentForkFallbackReason,
  type SubagentMcpGate,
  type SubagentOutputFormat,
  type SubagentProfile,
  type SubagentStatus,
  type SubagentUsage
} from '../contracts/subagent'
import {
  defineAgentTool,
  emitToolOutputDelta,
  registerTool,
  ToolValidationError,
  type RegisteredAgentTool
} from './contract'
import type { ResearchForkContext } from './delegate-research-tool'
import type { McpTool } from './mcp-tools'
import { createReadToolResult } from './read-tool-result'
import { ToolRegistry } from './registry'
import { createToolProgram } from './tool-program'

const MAX_WORKER_STREAM_BYTES = 512 * 1024
const WORKER_READ_HISTORY_BYTES = 4_096
const WORKER_EXTRA_TOOL_HISTORY_BYTES = 8_192
const HANDLE_RE = /^[a-f0-9]{24}$/

const JsonValueSchema = z.json()
const McpCallArgsSchema = z.object({
  serverId: z.string().min(1),
  tool: z.string().min(1)
})

interface ResolvedSubagentProvider {
  readonly provider: ChatProvider
  readonly modelKey?: string
  readonly thinkingEffort?: ThinkingSelection
}

interface SubagentArtifactSpillMeta {
  readonly workerId: string
  readonly role: string
  readonly byteLength: number
}

interface ChildRegistryRequest {
  readonly workerId: string
  readonly role: string
  readonly parentToolCallId: string
  readonly allowedTools: readonly string[]
  readonly permissionMode: PermissionMode
  readonly profile: SubagentProfile
  readonly delegationDepth: number
}

interface DelegateTaskToolOptions {
  /** Default provider used when `resolveProvider` does not supply a role-specific override. */
  readonly provider: ChatProvider
  /** Parent authorized tool registry used to derive monotonic toolset attenuation and execute calls. */
  readonly parentRegistry: ToolRegistry
  /** Optional factory to build a role/worker-specific child ToolRegistry (e.g., worktree + leases + attenuated permissions). */
  readonly createChildRegistry?: (request: ChildRegistryRequest) => ToolRegistry
  /** Parent's effective permission mode; child permissions can only narrow, never widen. Defaults to `'default'`. */
  readonly parentPermissionMode?: PermissionMode
  /** Current delegation depth of the calling agent (root coordinator = 0). */
  readonly currentDepth?: number
  /** Maximum allowed delegation depth for this coordinator (hard-capped at `MAX_DELEGATION_DEPTH = 4`). */
  readonly maxDelegationDepth?: number
  /** Calling agent's own delegation capability (`false` enforces depth cap 1). */
  readonly callerCanDelegate?: SubagentDelegationCapability
  /** Custom user-registered profiles merged on top of the 4 built-in profiles (`explorer`, `planner`, `verifier`, `adversary`). */
  readonly profiles?: readonly SubagentProfile[]
  /** Optional role-aware provider router for heterogeneous model/effort dispatch. */
  readonly resolveProvider?: (profile: SubagentProfile) => ResolvedSubagentProvider | undefined
  /** Parent model key used to detect heterogeneous worker models and safely downgrade `fork` to `isolated`. */
  readonly parentModelKey?: string
  /** Attributed project guidance injected into isolated workers. */
  readonly projectInstructions?: string
  /** Inherited prompt-cache retention policy; defaults to `'short'`. */
  readonly cacheRetention?: CacheRetention
  /** Allow fork mode when requested by a profile or call (defaults to `true`). */
  readonly allowFork?: boolean
  /** Supplies a snapshot of the active parent turn's warm KV-cache prefix for `contextMode: 'fork'`. */
  readonly getForkContext?: () => ResearchForkContext | undefined
  /** Optional parent telemetry context propagated to subagent runs via child spans. */
  readonly telemetry?: TelemetryContext
  /** Optional session-shared resumable worker snapshot LRU store (defaults to an internal 8-slot LRU). */
  readonly workerStore?: SubagentWorkerStore
  /** Optional Waggle CAS artifact spill callback invoked when a worker report exceeds 8 KiB. */
  readonly onSpillArtifact?: (
    content: string,
    meta: SubagentArtifactSpillMeta
  ) => string | undefined
  /** Optional parent observations store used as fallback CAS spillover if `onSpillArtifact` is omitted. */
  readonly parentObservations?: TurnObservations
  /** Optional MCP tool catalog used to enforce `profile.mcpGate` annotations fail-closed. */
  readonly mcpToolCatalog?: readonly McpTool[]
  /** Optional MCP annotation resolver used to enforce `profile.mcpGate` fail-closed. */
  readonly resolveMcpToolAnnotations?: (
    serverId: string,
    toolName: string
  ) => McpToolAnnotations | undefined
  /** Optional worker ID generator for deterministic testing. */
  readonly createWorkerId?: (role: string) => string
}

interface ResumableWorkerSnapshot {
  readonly workerId: string
  readonly role: string
  readonly effectiveContextMode: SubagentContextMode
  readonly forkPrefix: readonly ChatProviderMessage[]
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly forkInputBudgetTokens?: number
  readonly messages: readonly ChatProviderMessage[]
  readonly observations: TurnObservations
  readonly usage: AggregatedUsage
  readonly stepsUsed: number
  readonly delegationDepth: number
  readonly createdAt: number
  readonly updatedAt: number
}

interface MutableResumableWorkerSnapshot {
  workerId: string
  role: string
  effectiveContextMode: SubagentContextMode
  forkPrefix: readonly ChatProviderMessage[]
  forkTools?: readonly ChatProviderTool[]
  forkSessionId?: string
  forkInputBudgetTokens?: number
  messages: readonly ChatProviderMessage[]
  observations: TurnObservations
  usage: AggregatedUsage
  stepsUsed: number
  delegationDepth: number
  createdAt: number
  updatedAt: number
}

/**
 * Bounded per-session LRU store of resumable subagent worker snapshots (`MAX_RESUMABLE_WORKERS = 8`)
 * with strict mutual exclusion preventing concurrent resumption of an active worker.
 */
class SubagentWorkerStore {
  readonly #maxWorkers: number
  readonly #snapshots = new Map<string, ResumableWorkerSnapshot>()
  readonly #inFlight = new Set<string>()

  constructor(maxWorkers = MAX_RESUMABLE_WORKERS) {
    this.#maxWorkers = Math.max(1, Math.min(MAX_RESUMABLE_WORKERS, Math.floor(maxWorkers)))
  }

  get maxWorkers(): number {
    return this.#maxWorkers
  }

  get size(): number {
    return this.#snapshots.size
  }

  isInFlight(workerId: string): boolean {
    return this.#inFlight.has(workerId)
  }

  acquireInFlight(workerId: string): boolean {
    if (this.#inFlight.has(workerId)) return false
    this.#inFlight.add(workerId)
    return true
  }

  releaseInFlight(workerId: string): void {
    this.#inFlight.delete(workerId)
  }

  get(workerId: string): ResumableWorkerSnapshot | undefined {
    const existing = this.#snapshots.get(workerId)
    if (!existing) return undefined
    // Refresh LRU recency.
    this.#snapshots.delete(workerId)
    this.#snapshots.set(workerId, existing)
    return existing
  }

  has(workerId: string): boolean {
    return this.#snapshots.has(workerId)
  }

  set(snapshot: ResumableWorkerSnapshot): void {
    if (this.#snapshots.has(snapshot.workerId)) {
      this.#snapshots.delete(snapshot.workerId)
    }
    this.#snapshots.set(snapshot.workerId, snapshot)
    while (this.#snapshots.size > this.#maxWorkers) {
      let evictedKey: string | undefined
      for (const candidateKey of this.#snapshots.keys()) {
        if (!this.#inFlight.has(candidateKey)) {
          evictedKey = candidateKey
          break
        }
      }
      if (evictedKey === undefined) break
      this.#snapshots.delete(evictedKey)
    }
  }

  delete(workerId: string): boolean {
    if (this.#inFlight.has(workerId)) return false
    return this.#snapshots.delete(workerId)
  }

  listWorkerIds(): readonly string[] {
    return [...this.#snapshots.keys()]
  }

  clear(): void {
    this.#snapshots.clear()
    this.#inFlight.clear()
  }
}

class SubagentWorkerError extends Error {}

function boundedSubagentProvider(provider: ChatProvider): ChatProvider {
  let bytes = 0
  return {
    getModelCapabilities: provider.getModelCapabilities,
    async stream(input) {
      const stream = await provider.stream(input)
      return (async function* (): AsyncGenerator<ProviderStreamPart> {
        for await (const part of stream) {
          input.signal.throwIfAborted()
          bytes += Buffer.byteLength(JSON.stringify(part))
          if (bytes > MAX_WORKER_STREAM_BYTES) {
            throw new SubagentWorkerError(
              'The subagent stream output budget was reached. Narrow the assignment.'
            )
          }
          yield part
        }
      })()
    }
  }
}

function buildSettledForkPrefix(messages: readonly ChatProviderMessage[]): ChatProviderMessage[] {
  const cloned = structuredClone([...messages])
  const last = cloned.at(-1)
  if (last?.role === 'assistant' && last.parts.some((part) => part.type === 'tool-call')) {
    cloned.pop()
  }
  return cloned
}

function mergeProfiles(customProfiles?: readonly SubagentProfile[]): Map<string, SubagentProfile> {
  const map = new Map<string, SubagentProfile>()
  for (const profile of BUILTIN_SUBAGENT_PROFILES) {
    map.set(profile.id, profile)
  }
  if (customProfiles) {
    for (const custom of customProfiles) {
      map.set(custom.id, custom)
    }
  }
  return map
}

function findSubagentProfile(
  profiles: ReadonlyMap<string, SubagentProfile>,
  requestedRole: string
): SubagentProfile | undefined {
  const exact = profiles.get(requestedRole)
  if (exact) return exact
  const needle = requestedRole.trim().toLowerCase()
  for (const profile of profiles.values()) {
    if (profile.id.toLowerCase() === needle || profile.name.toLowerCase() === needle) {
      return profile
    }
  }
  return undefined
}

function stripOptionalJsonFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed)
  return fenced ? fenced[1].trim() : trimmed
}

function tryParseJsonValue(text: string): JsonValue | undefined {
  const unwrapped = stripOptionalJsonFence(text)
  if (!unwrapped) return undefined
  try {
    const parsed = JsonValueSchema.safeParse(JSON.parse(unwrapped))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function truncateUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars
  if (end > 0 && splitsPair(text, end)) end -= 1
  return text.slice(0, end)
}

function toSubagentUsage(usage: AggregatedUsage): SubagentUsage {
  return {
    inputTokens: Math.max(0, Math.round(usage.inputTokens)),
    cachedInputTokens: Math.max(0, Math.round(usage.cachedInputTokens)),
    cacheWriteTokens: Math.max(0, Math.round(usage.cacheWriteTokens)),
    outputTokens: Math.max(0, Math.round(usage.outputTokens)),
    reasoningTokens: Math.max(0, Math.round(usage.reasoningTokens)),
    totalTokens: Math.max(0, Math.round(usage.totalTokens)),
    stepsWithUsage: Math.max(0, Math.round(usage.stepsWithUsage))
  }
}

function mergeAggregatedUsage(base: AggregatedUsage, delta: AggregatedUsage): AggregatedUsage {
  return {
    inputTokens: base.inputTokens + delta.inputTokens,
    cachedInputTokens: base.cachedInputTokens + delta.cachedInputTokens,
    cacheWriteTokens: base.cacheWriteTokens + delta.cacheWriteTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    reasoningTokens: base.reasoningTokens + delta.reasoningTokens,
    totalTokens: base.totalTokens + delta.totalTokens,
    stepsWithUsage: base.stepsWithUsage + delta.stepsWithUsage
  }
}

function buildSubagentSystemPrompt(
  profile: SubagentProfile,
  outputFormat: SubagentOutputFormat
): string {
  const formatInstruction =
    outputFormat === 'json'
      ? ' Return your final response strictly as valid JSON (no markdown fences or surrounding prose).'
      : ''
  return `[Subagent Role: ${profile.name} (${profile.id})]\n${profile.instructions}\nUse at most ${profile.maxToolCalls} tool calls across ${profile.maxSteps} steps.${formatInstruction}`
}

function buildForkTaskPrefix(
  profile: SubagentProfile,
  allowedTools: readonly string[],
  outputFormat: SubagentOutputFormat
): string {
  const formatInstruction =
    outputFormat === 'json'
      ? '\nReturn your final response strictly as valid JSON (no markdown fences or surrounding prose).'
      : ''
  return `[Forked subagent role: ${profile.name} (${profile.id})]\n${profile.instructions}\nAuthorized tools for this worker: ${allowedTools.join(', ')}. Any call to another tool will be denied.${formatInstruction}\n\nTask:\n`
}

interface ForkResolution {
  readonly forkContext?: ResearchForkContext
  readonly fallbackReason?: SubagentForkFallbackReason
}

function resolveForkContext(
  requestedMode: SubagentContextMode,
  workerModelKey: string | undefined,
  options: DelegateTaskToolOptions
): ForkResolution {
  if (requestedMode !== 'fork') return {}
  if (options.allowFork === false) return { fallbackReason: 'fork_disabled' }
  if (
    options.parentModelKey !== undefined &&
    workerModelKey !== undefined &&
    workerModelKey !== options.parentModelKey
  ) {
    return { fallbackReason: 'heterogeneous_model' }
  }
  const candidate = options.getForkContext?.()
  if (!candidate) return { fallbackReason: 'missing_context' }
  if (candidate.idleTtlExpired) return { fallbackReason: 'cold_cache' }
  if (candidate.messages.length === 0 || buildSettledForkPrefix(candidate.messages).length === 0) {
    return { fallbackReason: 'missing_context' }
  }
  return { forkContext: candidate }
}

function lookupMcpAnnotations(
  serverId: string,
  toolName: string,
  options: DelegateTaskToolOptions
): McpToolAnnotations | undefined {
  if (options.resolveMcpToolAnnotations) {
    return options.resolveMcpToolAnnotations(serverId, toolName)
  }
  if (options.mcpToolCatalog) {
    const matched = options.mcpToolCatalog.find(
      (entry) => entry.serverId === serverId && entry.name === toolName
    )
    return matched?.annotations
  }
  return undefined
}

function checkMcpGate(
  call: ToolCall,
  mcpGate: SubagentMcpGate | undefined,
  options: DelegateTaskToolOptions
): string | null {
  if (!mcpGate || (!mcpGate.readOnlyOnly && !mcpGate.excludeDestructive)) return null
  if (call.toolName !== 'CallMcpTool') return null
  const parsed = McpCallArgsSchema.safeParse(call.input)
  if (!parsed.success) {
    return 'Subagent MCP gate blocked CallMcpTool: missing serverId or tool.'
  }
  const annotations = lookupMcpAnnotations(parsed.data.serverId, parsed.data.tool, options)
  if (!annotations) {
    return `Subagent MCP gate blocked CallMcpTool "${parsed.data.tool}": tool annotations are unavailable (fail-closed under mcpGate).`
  }
  if (mcpGate.readOnlyOnly && !annotations.readOnlyHint) {
    return `Subagent MCP gate blocked CallMcpTool "${parsed.data.tool}": profile requires readOnlyHint=true.`
  }
  if (mcpGate.excludeDestructive && annotations.destructiveHint) {
    return `Subagent MCP gate blocked CallMcpTool "${parsed.data.tool}": profile excludes destructive MCP tools.`
  }
  return null
}

function applyMcpSearchGate(call: ToolCall, mcpGate: SubagentMcpGate | undefined): ToolCall {
  if (!mcpGate || call.toolName !== 'SearchMcpTools') return call
  const nextInput: JsonObject = { ...call.input }
  if (mcpGate.readOnlyOnly) nextInput.readOnly = true
  if (mcpGate.excludeDestructive) nextInput.excludeDestructive = true
  return { ...call, input: nextInput }
}

interface EnforcedChildDispatcher {
  readonly definitions: readonly ChatProviderTool[]
  readonly historyBudgets: ReadonlyMap<string, number>
  executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
}

function createEnforcedChildDispatcher(
  baseChildRegistry: ToolRegistry,
  allowedToolNames: readonly string[],
  workerObservations: TurnObservations,
  mcpGate: SubagentMcpGate | undefined,
  options: DelegateTaskToolOptions
): EnforcedChildDispatcher {
  const allowedSet = new Set(allowedToolNames)
  const extraTools: RegisteredAgentTool[] = []
  const extraNames = new Set<string>()

  // Bind worker-scoped ReadToolResult and RunToolProgram ONLY when present in the
  // parent-intersected allowed toolset (preserving strict monotonic attenuation).
  if (allowedSet.has('ReadToolResult')) {
    extraTools.push(registerTool(createReadToolResult(workerObservations)))
    extraNames.add('ReadToolResult')
  }
  if (allowedSet.has('RunToolProgram')) {
    const programReads = baseChildRegistry.withActiveTools(
      ['Read', 'Glob', 'Grep'].filter((name) => allowedSet.has(name))
    )
    extraTools.push(registerTool(createToolProgram(() => programReads)))
    extraNames.add('RunToolProgram')
  }

  const extraRegistry = new ToolRegistry('(subagent-worker)', extraTools)
  const baseOnlyNames = allowedToolNames.filter((name) => !extraNames.has(name))
  const narrowedBase = baseChildRegistry.withActiveTools(baseOnlyNames)

  // Assemble schema-filtered tool definitions in exact profile order.
  const defByName = new Map<string, ChatProviderTool>()
  for (const def of narrowedBase.definitions) defByName.set(def.name, def)
  for (const def of extraRegistry.definitions) defByName.set(def.name, def)
  const definitions: ChatProviderTool[] = []
  for (const name of allowedToolNames) {
    const def = defByName.get(name)
    if (def) definitions.push(def)
  }

  const historyBudgets = new Map<string, number>()
  for (const def of definitions) {
    historyBudgets.set(
      def.name,
      extraNames.has(def.name) ? WORKER_EXTRA_TOOL_HISTORY_BYTES : WORKER_READ_HISTORY_BYTES
    )
  }

  const makeDeniedExecution = (call: ToolCall, reason: string): ToolExecution => {
    const now = Date.now()
    return {
      result: {
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: reason,
        isError: true
      },
      trace: {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        output: reason,
        isError: true,
        errorKind: 'denied',
        startedAt: now,
        finishedAt: now,
        durationMs: 0
      }
    }
  }

  return {
    definitions,
    historyBudgets,
    async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]> {
      const results: ToolExecution[] = []
      for (const rawCall of request.calls) {
        request.signal.throwIfAborted()
        if (!allowedSet.has(rawCall.toolName)) {
          results.push(
            makeDeniedExecution(
              rawCall,
              `Tool "${rawCall.toolName}" is not permitted for this subagent profile. Allowed tools: ${allowedToolNames.join(', ')}.`
            )
          )
          continue
        }
        const mcpBlock = checkMcpGate(rawCall, mcpGate, options)
        if (mcpBlock !== null) {
          results.push(makeDeniedExecution(rawCall, mcpBlock))
          continue
        }
        const call = applyMcpSearchGate(rawCall, mcpGate)
        const singleRequest: ToolBatchRequest = { ...request, calls: [call] }
        const settled = extraNames.has(call.toolName)
          ? await extraRegistry.executeBatch(singleRequest)
          : await narrowedBase.executeBatch(singleRequest)
        results.push(...settled)
      }
      return results
    }
  }
}

function buildResultDetails(result: DelegateTaskResult): JsonObject {
  const details: JsonObject = {
    workerId: result.workerId,
    role: result.role,
    status: result.status,
    summary: result.summary,
    usage: {
      inputTokens: result.usage.inputTokens,
      cachedInputTokens: result.usage.cachedInputTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      outputTokens: result.usage.outputTokens,
      reasoningTokens: result.usage.reasoningTokens,
      totalTokens: result.usage.totalTokens,
      stepsWithUsage: result.usage.stepsWithUsage
    },
    stepsUsed: result.stepsUsed,
    delegationDepth: result.delegationDepth
  }
  if (result.artifactHandle !== undefined) details.artifactHandle = result.artifactHandle
  if (result.structuredOutput !== undefined) details.structuredOutput = result.structuredOutput
  if (result.effectiveContextMode !== undefined) {
    details.effectiveContextMode = result.effectiveContextMode
  }
  if (result.forkFallbackReason !== undefined) {
    details.forkFallbackReason = result.forkFallbackReason
  }
  if (result.resumed !== undefined) details.resumed = result.resumed
  if (result.error !== undefined) details.error = result.error
  return details
}

/**
 * Programmable Role-Based Child Agent tool (`DelegateTask`) supporting built-in and custom
 * profiles, hard delegation depth bounds (`MAX_DELEGATION_DEPTH = 4`), monotonic permission
 * and toolset attenuation, isolated vs warm-fork KV-cache routing, bounded resumable worker
 * LRU (`MAX_RESUMABLE_WORKERS = 8`), Waggle CAS `artifactHandle` spillover (> 8 KiB), and
 * validated JSON output with 1 automatic repair retry.
 */
function createDelegateTaskTool(options: DelegateTaskToolOptions) {
  const profiles = mergeProfiles(options.profiles)
  const workerStore = options.workerStore ?? new SubagentWorkerStore(MAX_RESUMABLE_WORKERS)
  const currentDepth = options.currentDepth ?? 0
  const effectiveMaxDepth = resolveEffectiveMaxDelegationDepth(
    options.maxDelegationDepth,
    options.callerCanDelegate
  )
  const parentPermissionMode: PermissionMode = options.parentPermissionMode ?? 'default'
  const cacheRetention: CacheRetention = options.cacheRetention ?? 'short'
  const createWorkerId =
    options.createWorkerId ?? ((role: string) => `wrk_${role}_${randomUUID().slice(0, 8)}`)

  return defineAgentTool({
    name: 'DelegateTask',
    description:
      "Delegate a focused subtask to a role-specialized child subagent (built-in roles: 'explorer', 'planner', 'verifier', 'adversary', or registered custom roles), or resume a previous worker via resumeWorkerId + followUp. Enforces strict delegation depth limits (<= 4), monotonic permission/toolset attenuation, isolated or warm-fork KV-cache routing, Waggle CAS spillover for outputs > 8 KiB, and optional validated JSON output.",
    inputSchema: DelegateTaskInputSchema,
    isConcurrencySafe: () => false,
    operation: () => ({ kind: 'read-only' }),
    async validateInput(input) {
      if (!canDelegateAtDepth(currentDepth, effectiveMaxDepth, options.callerCanDelegate)) {
        return {
          message: `Delegation depth limit reached (currentDepth=${currentDepth}, maxAllowedDepth=${effectiveMaxDepth}, hardCap=${MAX_DELEGATION_DEPTH}). Complete the remaining work directly instead of delegating further.`
        }
      }

      if (input.resumeWorkerId !== undefined) {
        const prompt = input.followUp ?? input.task
        if (!prompt) {
          return {
            message:
              'When resumeWorkerId is provided, include followUp (or task) with instructions.'
          }
        }
        if (workerStore.isInFlight(input.resumeWorkerId)) {
          return {
            message: `Worker "${input.resumeWorkerId}" is currently active and cannot be resumed concurrently.`
          }
        }
        const existing = workerStore.get(input.resumeWorkerId)
        if (!existing) {
          return {
            message: `Unknown or evicted workerId "${input.resumeWorkerId}". Start a new DelegateTask call with role and task instead.`
          }
        }
        if (input.role !== undefined) {
          const matchedRole = findSubagentProfile(profiles, input.role)
          if (!matchedRole || matchedRole.id !== existing.role) {
            return {
              message: `Cannot resume worker "${input.resumeWorkerId}" (role "${existing.role}") with mismatched role "${input.role}".`
            }
          }
        }
        return null
      }

      if (!input.task) {
        return {
          message:
            'Provide task when starting a new subagent, or provide resumeWorkerId and followUp.'
        }
      }

      const requestedRole = input.role ?? 'explorer'
      const profile = findSubagentProfile(profiles, requestedRole)
      if (!profile) {
        const available = [...profiles.keys()].join(', ')
        return {
          message: `Unknown subagent role "${requestedRole}". Available roles: ${available}.`
        }
      }

      const parentToolNames = options.parentRegistry.definitions.map((def) => def.name)
      const attenuatedTools = intersectAllowedTools(parentToolNames, profile.allowedTools)
      if (attenuatedTools.length === 0) {
        return {
          message: `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
        }
      }

      return null
    },
    async execute(input, context) {
      if (!canDelegateAtDepth(currentDepth, effectiveMaxDepth, options.callerCanDelegate)) {
        throw new ToolValidationError(
          `Delegation depth limit reached (currentDepth=${currentDepth}, maxAllowedDepth=${effectiveMaxDepth}, hardCap=${MAX_DELEGATION_DEPTH}).`
        )
      }

      const resumeWorkerId = input.resumeWorkerId
      const isResume = resumeWorkerId !== undefined
      let existingSnapshot: ResumableWorkerSnapshot | undefined
      if (resumeWorkerId !== undefined) {
        if (!workerStore.acquireInFlight(resumeWorkerId)) {
          throw new ToolValidationError(
            `Worker "${resumeWorkerId}" is currently active and cannot be resumed concurrently.`
          )
        }
        existingSnapshot = workerStore.get(resumeWorkerId)
        if (!existingSnapshot) {
          workerStore.releaseInFlight(resumeWorkerId)
          throw new ToolValidationError(
            `Unknown or evicted workerId "${resumeWorkerId}". Start a new DelegateTask call.`
          )
        }
      }

      const roleId = existingSnapshot?.role ?? input.role ?? 'explorer'
      const profile = findSubagentProfile(profiles, roleId)
      if (!profile) {
        if (resumeWorkerId !== undefined) workerStore.releaseInFlight(resumeWorkerId)
        throw new ToolValidationError(`Unknown subagent role "${roleId}".`)
      }

      const workerId = existingSnapshot?.workerId ?? createWorkerId(profile.id)
      if (!isResume) {
        if (!workerStore.acquireInFlight(workerId)) {
          throw new ToolValidationError(`Worker "${workerId}" is already active.`)
        }
      }

      const delegationDepth = existingSnapshot?.delegationDepth ?? currentDepth + 1
      const outputFormat: SubagentOutputFormat = input.outputFormat ?? 'markdown'
      const resolvedProvider = options.resolveProvider?.(profile)
      const workerProvider = resolvedProvider?.provider ?? options.provider
      const workerModelKey = resolvedProvider?.modelKey ?? profile.modelKey
      const workerThinkingEffort: ThinkingSelection =
        resolvedProvider?.thinkingEffort ?? profile.thinkingEffort ?? 'none'

      // Monotonic permission & toolset attenuation.
      const effectivePermissionMode = attenuatePermissionMode(
        parentPermissionMode,
        profile.permissionMode
      )
      const parentToolNames = options.parentRegistry.definitions.map((def) => def.name)
      const allowedTools = intersectAllowedTools(parentToolNames, profile.allowedTools)
      if (allowedTools.length === 0) {
        workerStore.releaseInFlight(workerId)
        throw new ToolValidationError(
          `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
        )
      }

      // Context mode resolution: isolated vs warm fork.
      let effectiveContextMode: SubagentContextMode
      let forkFallbackReason: SubagentForkFallbackReason | undefined
      let forkPrefix: ChatProviderMessage[]
      let forkTools: readonly ChatProviderTool[] | undefined
      let forkSessionId: string | undefined
      let forkInputBudgetTokens: number | undefined

      if (existingSnapshot) {
        effectiveContextMode = existingSnapshot.effectiveContextMode
        forkPrefix = structuredClone([...existingSnapshot.forkPrefix])
        forkTools = existingSnapshot.forkTools
        forkSessionId = existingSnapshot.forkSessionId
        forkInputBudgetTokens = existingSnapshot.forkInputBudgetTokens
      } else {
        const requestedContextMode: SubagentContextMode = input.contextMode ?? profile.contextMode
        const forkResolution = resolveForkContext(requestedContextMode, workerModelKey, options)
        forkFallbackReason = forkResolution.fallbackReason
        if (forkResolution.forkContext) {
          effectiveContextMode = 'fork'
          forkPrefix = buildSettledForkPrefix(forkResolution.forkContext.messages)
          forkTools = forkResolution.forkContext.tools
          forkSessionId = forkResolution.forkContext.sessionId
          forkInputBudgetTokens = forkResolution.forkContext.inputBudgetTokens
        } else {
          effectiveContextMode = 'isolated'
          forkPrefix = []
        }
      }

      const workerObservations = existingSnapshot?.observations ?? new TurnObservations()
      const baseChildRegistry = options.createChildRegistry
        ? options.createChildRegistry({
            workerId,
            role: profile.id,
            parentToolCallId: context.toolCallId,
            allowedTools,
            permissionMode: effectivePermissionMode,
            profile,
            delegationDepth
          })
        : options.parentRegistry.withActiveTools(allowedTools)

      const dispatcher = createEnforcedChildDispatcher(
        baseChildRegistry,
        allowedTools,
        workerObservations,
        profile.mcpGate,
        options
      )

      const promptText = isResume ? (input.followUp ?? input.task ?? '') : (input.task ?? '')
      let messages: ChatProviderMessage[]
      if (existingSnapshot) {
        messages = [
          ...structuredClone([...existingSnapshot.messages]),
          { role: 'user', parts: [{ type: 'text', text: promptText }] }
        ]
      } else if (effectiveContextMode === 'fork') {
        messages = [
          {
            role: 'user',
            parts: [
              {
                type: 'text',
                text: `${buildForkTaskPrefix(profile, allowedTools, outputFormat)}${promptText}`
              }
            ]
          }
        ]
      } else {
        messages = [
          {
            role: 'system',
            parts: [{ type: 'text', text: buildSubagentSystemPrompt(profile, outputFormat) }]
          }
        ]
        if (options.projectInstructions) {
          messages.push({
            role: 'user',
            parts: [{ type: 'text', text: options.projectInstructions }]
          })
        }
        messages.push({ role: 'user', parts: [{ type: 'text', text: promptText }] })
      }

      const emitProgress = (status: 'started' | 'resumed' | SubagentStatus): void => {
        if (!context.signal.aborted) {
          emitToolOutputDelta(context, {
            stream: 'preview',
            delta: formatSubagentProgress(workerId, profile.id, status)
          })
        }
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), profile.timeoutMs)
      const signal = AbortSignal.any([context.signal, controller.signal])

      const forkPrefixTokens =
        forkPrefix.length > 0
          ? estimatePreparedContextTokens(forkPrefix, []).estimatedInputTokens
          : 0
      const effectiveBudget =
        effectiveContextMode === 'fork'
          ? Math.max(profile.maxInputTokens, forkInputBudgetTokens ?? 128_000)
          : profile.maxInputTokens

      // Schema-filtered tools in isolated mode; verbatim parent Token-0 tools in fork mode
      // while runtime dispatch strictly enforces `allowedTools` and `mcpGate`.
      const toolContext = {
        observations: workerObservations,
        definitions:
          effectiveContextMode === 'fork' && forkTools !== undefined
            ? forkTools
            : dispatcher.definitions,
        historyBudgets: dispatcher.historyBudgets
      }

      const boundedProvider = boundedSubagentProvider(workerProvider)
      const workerTelemetry = options.telemetry
        ? createChildTelemetryContext(options.telemetry, `delegate-task:${profile.id}:${workerId}`)
        : undefined
      const sharedPrefixKey = `subagent-${profile.id}-${workerId}`

      let callsLeft = profile.maxToolCalls
      let canCallTools = true
      let rawReport = ''
      let invocationSteps = 0
      let invocationUsage = emptyAggregatedUsage()
      let latestWorkerHistory: ChatProviderMessage[] = messages

      const buildPreparedRequest = (
        history: readonly ChatProviderMessage[],
        allowToolsInStep: boolean
      ) => {
        const workerBudget = effectiveBudget - forkPrefixTokens
        if (workerBudget <= 0) {
          throw new SubagentWorkerError(
            'The subagent input token budget was reached. Narrow the assignment.'
          )
        }
        const { request, measurement } = prepareTurnInput({
          history,
          toolContext,
          applicationInputBudgetTokens: workerBudget,
          toolsAllowed: true,
          thinkingEffort: workerThinkingEffort,
          signal,
          prepareMessages: (projected) => [...projected]
        })
        if (forkPrefixTokens + measurement.estimatedInputTokens > effectiveBudget) {
          throw new SubagentWorkerError(
            'The subagent input token budget was reached. Narrow the assignment.'
          )
        }
        if (forkPrefix.length > 0) {
          request.messages = [...forkPrefix, ...request.messages]
        }
        request.cacheRetention = cacheRetention
        request.sessionId = effectiveContextMode === 'fork' ? forkSessionId : sharedPrefixKey
        request.collectPerformanceMetrics = true
        if (!allowToolsInStep && request.tools?.length) {
          request.toolChoice = 'none'
        }
        return request
      }

      emitProgress(isResume ? 'resumed' : 'started')

      try {
        const loopOptions: Parameters<typeof runModelLoop>[0] = {
          provider: boundedProvider,
          messages,
          signal,
          thinkingEffort: workerThinkingEffort,
          maxSteps: profile.maxSteps,
          maxAttempts: 1,
          prepareNextStep({ step, history, toolsAllowed }) {
            const nextCanCall = toolsAllowed && step < profile.maxSteps && callsLeft > 0
            if (nextCanCall && callsLeft > 2 && step < profile.maxSteps - 1) return
            const rounds = profile.maxSteps - step
            const text = nextCanCall
              ? `You have ${callsLeft} tool call${callsLeft === 1 ? '' : 's'} left across at most ${rounds} round${rounds === 1 ? '' : 's'}. Conclude now if evidence is sufficient.`
              : 'Produce your final report using the evidence collected so far.'
            return [...history, { role: 'user', parts: [{ type: 'text', text }] }]
          },
          prepareStep(history, toolsAllowed, { step }) {
            latestWorkerHistory = [...history]
            canCallTools = toolsAllowed && step < profile.maxSteps && callsLeft > 0
            return buildPreparedRequest(history, canCallTools)
          },
          registry: {
            executeBatch(request: ToolBatchRequest) {
              if (request.calls.length > (canCallTools ? callsLeft : 0)) {
                throw new SubagentWorkerError(
                  `The subagent tool call limit (${profile.maxToolCalls}) was reached.`
                )
              }
              callsLeft -= request.calls.length
              return dispatcher.executeBatch(request)
            }
          },
          onEvent(event) {
            if (event.type === 'step_end') {
              invocationUsage = addProviderUsage(invocationUsage, event.usage)
            }
          },
          onStep(step) {
            invocationSteps += 1
            latestWorkerHistory = [...latestWorkerHistory, step.assistant]
            if (step.toolResults.length > 0) {
              latestWorkerHistory = [
                ...latestWorkerHistory,
                { role: 'tool', parts: step.toolResults }
              ]
              rawReport = ''
              return
            }
            for (const part of step.assistant.parts) {
              if (part.type === 'text') rawReport += part.text
            }
          }
        }
        if (workerTelemetry !== undefined) loopOptions.telemetry = workerTelemetry

        await runModelLoop(loopOptions)
        signal.throwIfAborted()

        let finalReport = rawReport.trim()
        if (!finalReport) {
          throw new SubagentWorkerError('The subagent returned an empty response.')
        }

        // JSON output validation with 1 automatic repair retry if malformed.
        let structuredOutput: JsonValue | undefined
        if (outputFormat === 'json') {
          structuredOutput = tryParseJsonValue(finalReport)
          if (structuredOutput === undefined && !signal.aborted) {
            const repairHistory: ChatProviderMessage[] = [
              ...latestWorkerHistory,
              {
                role: 'user',
                parts: [
                  {
                    type: 'text',
                    text: 'Your previous response was not valid JSON. Reformat ONLY your previous findings into a strictly valid JSON value with no markdown fences or surrounding prose. Do not call any tools.'
                  }
                ]
              }
            ]
            let repairedText = ''
            const repairOptions: Parameters<typeof runModelLoop>[0] = {
              provider: boundedProvider,
              messages: repairHistory,
              signal,
              thinkingEffort: workerThinkingEffort,
              maxSteps: 1,
              maxAttempts: 1,
              prepareStep(history) {
                return buildPreparedRequest(history, false)
              },
              registry: {
                executeBatch() {
                  throw new SubagentWorkerError(
                    'Tool calls are disabled during JSON format repair.'
                  )
                }
              },
              onEvent(event) {
                if (event.type === 'step_end') {
                  invocationUsage = addProviderUsage(invocationUsage, event.usage)
                }
              },
              onStep(step) {
                invocationSteps += 1
                latestWorkerHistory = [...repairHistory, step.assistant]
                for (const part of step.assistant.parts) {
                  if (part.type === 'text') repairedText += part.text
                }
              }
            }
            if (workerTelemetry !== undefined) repairOptions.telemetry = workerTelemetry
            await runModelLoop(repairOptions)
            signal.throwIfAborted()

            const trimmedRepair = repairedText.trim()
            structuredOutput = tryParseJsonValue(trimmedRepair)
            if (structuredOutput === undefined) {
              const totalUsage = existingSnapshot
                ? mergeAggregatedUsage(existingSnapshot.usage, invocationUsage)
                : invocationUsage
              const totalSteps = (existingSnapshot?.stepsUsed ?? 0) + invocationSteps
              const failedResult: DelegateTaskResult = {
                workerId,
                role: profile.id,
                status: 'failed',
                summary: 'Subagent returned malformed JSON after one automatic repair retry.',
                usage: toSubagentUsage(totalUsage),
                stepsUsed: totalSteps,
                delegationDepth,
                effectiveContextMode,
                resumed: isResume,
                error: 'Invalid JSON output after repair retry.'
              }
              if (forkFallbackReason !== undefined) {
                failedResult.forkFallbackReason = forkFallbackReason
              }
              emitProgress('failed')
              return {
                output: JSON.stringify(failedResult),
                details: buildResultDetails(failedResult)
              }
            }
            finalReport = JSON.stringify(structuredOutput)
          } else if (structuredOutput !== undefined) {
            finalReport = JSON.stringify(structuredOutput)
          }
        }

        // Persist updated worker state into bounded session LRU for future resumption.
        const cumulativeUsage = existingSnapshot
          ? mergeAggregatedUsage(existingSnapshot.usage, invocationUsage)
          : invocationUsage
        const cumulativeSteps = (existingSnapshot?.stepsUsed ?? 0) + invocationSteps
        const nowTs = Date.now()
        const snapshotToSave: MutableResumableWorkerSnapshot = {
          workerId,
          role: profile.id,
          effectiveContextMode,
          forkPrefix,
          messages: structuredClone(latestWorkerHistory),
          observations: workerObservations,
          usage: cumulativeUsage,
          stepsUsed: cumulativeSteps,
          delegationDepth,
          createdAt: existingSnapshot?.createdAt ?? nowTs,
          updatedAt: nowTs
        }
        if (forkTools !== undefined) snapshotToSave.forkTools = forkTools
        if (forkSessionId !== undefined) snapshotToSave.forkSessionId = forkSessionId
        if (forkInputBudgetTokens !== undefined) {
          snapshotToSave.forkInputBudgetTokens = forkInputBudgetTokens
        }
        workerStore.set(snapshotToSave)

        // Waggle CAS artifactHandle spillover when output > 8 KiB.
        const reportBytes = Buffer.byteLength(finalReport, 'utf8')
        let summary = finalReport
        let artifactHandle: string | undefined

        if (reportBytes > SUBAGENT_SPILL_BYTES) {
          const candidateHandle =
            options.onSpillArtifact?.(finalReport, {
              workerId,
              role: profile.id,
              byteLength: reportBytes
            }) ??
            options.parentObservations?.storeExternal(finalReport, {
              toolName: 'DelegateTask',
              toolCallId: context.toolCallId,
              kind: 'subagent_report'
            })
          if (candidateHandle !== undefined && HANDLE_RE.test(candidateHandle)) {
            artifactHandle = candidateHandle
            const preview = truncateUtf16Safe(finalReport, SUBAGENT_PREVIEW_CHARS).trimEnd()
            summary = `${preview}\n\n[Full subagent report (${reportBytes} bytes) spilled to CAS; call ReadToolResult with handle "${artifactHandle}" to inspect.]`
          } else {
            const preview = truncateUtf16Safe(finalReport, SUBAGENT_PREVIEW_CHARS).trimEnd()
            summary = `${preview}\n\n[Subagent report truncated from ${reportBytes} bytes.]`
          }
        }

        const result: DelegateTaskResult = {
          workerId,
          role: profile.id,
          status: 'completed',
          summary,
          usage: toSubagentUsage(cumulativeUsage),
          stepsUsed: cumulativeSteps,
          delegationDepth,
          effectiveContextMode,
          resumed: isResume
        }
        if (artifactHandle !== undefined) result.artifactHandle = artifactHandle
        if (structuredOutput !== undefined) result.structuredOutput = structuredOutput
        if (forkFallbackReason !== undefined) result.forkFallbackReason = forkFallbackReason

        emitProgress('completed')
        return {
          output: JSON.stringify(result),
          details: buildResultDetails(result)
        }
      } catch (error) {
        const parentAborted = context.signal.aborted
        if (parentAborted) {
          // Ensure abort drains cleanly and propagates AbortError to caller.
          context.signal.throwIfAborted()
        }

        const timedOut = controller.signal.aborted
        const status: SubagentStatus = timedOut ? 'timeout' : 'failed'
        const reason = timedOut
          ? `The subagent "${profile.id}" timed out after ${profile.timeoutMs}ms.`
          : error instanceof StepLimitError
            ? `The subagent "${profile.id}" reached its step limit (${profile.maxSteps}).`
            : error instanceof SubagentWorkerError
              ? error.message
              : error instanceof Error
                ? error.message
                : 'The subagent failed unexpectedly.'

        const cumulativeUsage = existingSnapshot
          ? mergeAggregatedUsage(existingSnapshot.usage, invocationUsage)
          : invocationUsage
        const cumulativeSteps = (existingSnapshot?.stepsUsed ?? 0) + invocationSteps

        const failedResult: DelegateTaskResult = {
          workerId,
          role: profile.id,
          status,
          summary: reason,
          usage: toSubagentUsage(cumulativeUsage),
          stepsUsed: cumulativeSteps,
          delegationDepth,
          effectiveContextMode,
          resumed: isResume,
          error: reason
        }
        if (forkFallbackReason !== undefined) failedResult.forkFallbackReason = forkFallbackReason

        emitProgress(status)
        return {
          output: JSON.stringify(failedResult),
          details: buildResultDetails(failedResult)
        }
      } finally {
        clearTimeout(timer)
        controller.abort()
        workerStore.releaseInFlight(workerId)
      }
    }
  })
}

export {
  SubagentWorkerStore,
  createDelegateTaskTool,
  type ChildRegistryRequest,
  type DelegateTaskToolOptions,
  type ResolvedSubagentProvider,
  type ResumableWorkerSnapshot,
  type SubagentArtifactSpillMeta
}
