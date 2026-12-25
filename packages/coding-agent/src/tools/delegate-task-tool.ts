import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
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
  hasMutatingSubagentTool,
  intersectAllowedTools,
  MAX_DELEGATION_DEPTH,
  MAX_OWNED_PATHS,
  MAX_RESUMABLE_WORKERS,
  resolveEffectiveMaxDelegationDepth,
  SUBAGENT_PREVIEW_CHARS,
  SUBAGENT_SPILL_BYTES,
  SubagentOwnedPathSchema,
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
  createFileLeaseInterceptor,
  FileLeaseRegistry,
  normalizeWorkspaceRelativePath
} from '../workspace/file-leases'
import {
  executePatchTransaction,
  type ExecutePatchTransactionInput,
  type PatchTransactionResult
} from '../workspace/patch-transaction'
import {
  createBulkheadGuardInterceptor,
  createWorktreeWorkerBashOperations,
  type WorktreeLease,
  type WorktreePool,
  type WorktreeWorkerBashOperationsOptions
} from '../workspace/worktree-pool'
import { extractBashNetworkDirection, isZeroLocalReadBashCommand } from './bash-intent'
import { createBashTool } from './bash-tool'
import {
  defineAgentTool,
  emitToolOutputDelta,
  registerTool,
  ToolValidationError,
  type RegisteredAgentTool
} from './contract'
import type { ResearchForkContext } from './delegate-research-tool'
import type { ToolInterceptors } from './execution/interceptors'
import type { McpTool } from './mcp-tools'
import { SessionApprovalRules } from './permissions'
import { createReadToolResult } from './read-tool-result'
import { composeRegistryInterceptors, ToolInterceptorBlockedError, ToolRegistry } from './registry'
import {
  createToolProgram,
  type McpToolClassification,
  type ProgramTaintSummary,
  type ToolProgramOptions
} from './tool-program'

const MAX_WORKER_STREAM_BYTES = 512 * 1024
const WORKER_READ_HISTORY_BYTES = 4_096
const WORKER_EXTRA_TOOL_HISTORY_BYTES = 8_192
const HANDLE_RE = /^[a-f0-9]{24}$/

const JsonValueSchema = z.json()
const BashCommandInputSchema = z.object({ command: z.string() })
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
  readonly cwd?: string
  readonly interceptors?: ToolInterceptors
}

type SubagentRootEvidence = string | JsonObject

interface SubagentBeforeDelegateContext {
  readonly workerId: string
  readonly role: string
  readonly profile: SubagentProfile
  readonly parentToolCallId: string
  readonly task: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly allowedTools: readonly string[]
  readonly permissionMode: PermissionMode
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
  readonly rootEvidence?: SubagentRootEvidence
  readonly signal: AbortSignal
}

type SubagentBeforeDelegateDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'block'; readonly reason: string }
  | {
      readonly action: 'modify'
      readonly task?: string
      readonly ownedPaths?: readonly string[]
    }

interface SubagentAfterDelegateContext {
  readonly workerId: string
  readonly role: string
  readonly profile: SubagentProfile
  readonly parentToolCallId: string
  readonly task: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly allowedTools: readonly string[]
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly result: DelegateTaskResult
  readonly rawReport?: string
  readonly rootEvidence?: SubagentRootEvidence
  readonly signal: AbortSignal
}

type SubagentAfterDelegateDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'block'; readonly reason: string }
  | { readonly action: 'redact'; readonly summary: string; readonly reason?: string }

interface WritableWorkerLoopOutcome {
  readonly status: 'completed' | 'failed' | 'timeout'
  readonly finalReport?: string
  readonly structuredOutput?: JsonValue
  readonly error?: string
  readonly latestWorkerHistory: readonly ChatProviderMessage[]
  readonly invocationSteps: number
  readonly invocationUsage: AggregatedUsage
}

interface WritableWorkerRunInput {
  readonly worktreePath: string
  readonly interceptors?: ToolInterceptors
  readonly childRegistry?: ToolRegistry
}

interface WritableWorkerExecutionRequest {
  readonly workerId: string
  readonly role: string
  readonly parentToolCallId: string
  readonly mainCwd: string
  readonly profile: SubagentProfile
  readonly allowedTools: readonly string[]
  readonly permissionMode: PermissionMode
  readonly ownedPaths: readonly string[]
  readonly verifyCommand?: string
  readonly delegationDepth: number
  readonly signal: AbortSignal
  readonly runInWorktree: (input: WritableWorkerRunInput) => Promise<WritableWorkerLoopOutcome>
}

interface WritableWorkerExecutionResult {
  readonly outcome: WritableWorkerLoopOutcome
  readonly patchResult?: PatchTransactionResult
}

interface SubagentPatchTransactionOptions {
  readonly verifyTimeoutMs?: number
  readonly gitExecutable?: string
  readonly runVerifyCommand?: ExecutePatchTransactionInput['runVerifyCommand']
  readonly verifySandboxMode?: ExecutePatchTransactionInput['verifySandboxMode']
  readonly verifySandboxFailClosed?: ExecutePatchTransactionInput['verifySandboxFailClosed']
  readonly verifyDenyNetwork?: ExecutePatchTransactionInput['verifyDenyNetwork']
  readonly preserveWorktreeOnPatchFailure?: boolean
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
  /** Custom user-registered profiles merged on top of built-in profiles (or exclusive when `replaceBuiltInProfiles` is true). */
  readonly profiles?: readonly SubagentProfile[]
  /** When true, only `profiles` are registered without implicitly merging extra built-in roles such as `coder`. */
  readonly replaceBuiltInProfiles?: boolean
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
  /** Fail closed on any child tool call requiring interactive approval (for headless/background workers). */
  readonly dontAsk?: boolean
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
  /** Optional initial taint snapshot inherited from the parent turn into the worker and its RunToolProgram. */
  readonly getInitialTaint?: ToolProgramOptions['getInitialTaint']
  /** Optional taint propagation callback notifying parent when the worker reads private data or ingests external output. */
  readonly onTaintObserved?: ToolProgramOptions['onTaintObserved']
  /** Optional isolated WorktreePool enabling built-in worktree + lease + bulkhead + patch-transaction execution for writable roles. */
  readonly worktreePool?: WorktreePool
  /** Optional FileLeaseRegistry paired with `worktreePool` (defaults to an internal registry when `worktreePool` is set). */
  readonly fileLeases?: FileLeaseRegistry
  /** Optional configuration forwarded to `executePatchTransaction` for built-in writable worker commits. */
  readonly patchTransaction?: SubagentPatchTransactionOptions
  /** Optional worktree OS sandbox Bash options for built-in writable `worktreePool` workers. */
  readonly worktreeBash?: WorktreeWorkerBashOperationsOptions
  /** Optional custom isolated worktree orchestrator for writable roles (alternative to built-in `worktreePool`). */
  readonly runWritableWorker?: (
    request: WritableWorkerExecutionRequest
  ) => Promise<WritableWorkerExecutionResult>
  /** Optional outbound handoff hook invoked before spawning/resuming a worker (fails closed on block or throw). */
  readonly onBeforeDelegate?: (
    context: SubagentBeforeDelegateContext
  ) => Promise<SubagentBeforeDelegateDecision | void> | SubagentBeforeDelegateDecision | void
  /** Optional return handoff hook invoked before returning a worker summary to the parent (fails closed on block or throw). */
  readonly onAfterDelegate?: (
    context: SubagentAfterDelegateContext
  ) => Promise<SubagentAfterDelegateDecision | void> | SubagentAfterDelegateDecision | void
  /** Host-side root evidence passed ONLY to handoff hooks (`onBeforeDelegate`/`onAfterDelegate`); never injected into worker prompts. */
  readonly rootEvidence?: SubagentRootEvidence
  /** Dynamic host-side root evidence getter passed ONLY to handoff hooks; never injected into worker prompts. */
  readonly getRootEvidence?: () => SubagentRootEvidence | undefined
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
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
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
  ownedPaths?: readonly string[]
  verifyCommand?: string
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

function mergeProfiles(
  customProfiles?: readonly SubagentProfile[],
  replaceBuiltInProfiles = false
): Map<string, SubagentProfile> {
  const map = new Map<string, SubagentProfile>()
  if (!replaceBuiltInProfiles) {
    for (const profile of BUILTIN_SUBAGENT_PROFILES) {
      map.set(profile.id, profile)
    }
  }
  if (customProfiles) {
    for (const custom of customProfiles) {
      map.set(custom.id, custom)
    }
  }
  return map
}

function validateOwnedPathsList(
  ownedPaths: readonly string[] | undefined,
  roleId: string
):
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly message: string } {
  if (!ownedPaths || ownedPaths.length === 0) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" requires non-empty ownedPaths (workspace-relative files, directories, or globs) to scope mutations.`
    }
  }
  if (ownedPaths.length > MAX_OWNED_PATHS) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" cannot exceed ${MAX_OWNED_PATHS} ownedPaths entries.`
    }
  }
  const normalized: string[] = []
  for (const rawPath of ownedPaths) {
    const schemaCheck = SubagentOwnedPathSchema.safeParse(rawPath)
    if (!schemaCheck.success) {
      return {
        ok: false,
        message: `Invalid ownedPaths entry "${rawPath}" for role "${roleId}": ${schemaCheck.error.issues[0]?.message ?? 'must be workspace-relative'}`
      }
    }
    try {
      normalized.push(normalizeWorkspaceRelativePath(schemaCheck.data))
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error
            ? `Invalid ownedPaths entry "${rawPath}" for role "${roleId}": ${error.message}`
            : `Invalid ownedPaths entry "${rawPath}" for role "${roleId}".`
      }
    }
  }
  return { ok: true, paths: normalized }
}

interface ResolvedChildAllowedTools {
  readonly allowedTools: string[]
  readonly childCanDelegate: boolean
}

function resolveChildAllowedTools(
  parentRegistry: ToolRegistry,
  profile: SubagentProfile,
  childNextDepth: number,
  effectiveMaxDepth: number
): ResolvedChildAllowedTools {
  const childCanDelegate =
    profile.canDelegate !== undefined &&
    profile.canDelegate !== false &&
    canDelegateAtDepth(childNextDepth, effectiveMaxDepth, profile.canDelegate)
  const parentToolNames = parentRegistry.definitions.map((def) => def.name)
  const effectiveParentTools = childCanDelegate
    ? [...parentToolNames, 'DelegateTask']
    : parentToolNames.filter((name) => name !== 'DelegateTask')
  return {
    allowedTools: intersectAllowedTools(effectiveParentTools, profile.allowedTools),
    childCanDelegate
  }
}

function checkWritableRolePreconditions(
  roleId: string,
  ownedPaths: readonly string[] | undefined,
  options: DelegateTaskToolOptions
):
  | { readonly ok: true; readonly paths: readonly string[]; readonly mainCwd: string }
  | { readonly ok: false; readonly message: string } {
  const pathCheck = validateOwnedPathsList(ownedPaths, roleId)
  if (!pathCheck.ok) return pathCheck
  if (!options.runWritableWorker && !options.worktreePool) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" requires isolated worktree execution (configure worktreePool or runWritableWorker). Refusing to run writable subagent against shared main workspace.`
    }
  }
  const mainCwd = options.parentRegistry.cwd
  if (!mainCwd || mainCwd.startsWith('(')) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" requires a concrete workspace directory; refusing to execute without worktree isolation.`
    }
  }
  return { ok: true, paths: pathCheck.paths, mainCwd }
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

interface ChildDispatcherContext {
  readonly profile: SubagentProfile
  readonly effectivePermissionMode: PermissionMode
  readonly delegationDepth: number
  readonly effectiveMaxDepth: number
  readonly childCanDelegate: boolean
  readonly workerProvider: ChatProvider
  readonly workerModelKey?: string
  readonly workerTelemetry?: TelemetryContext
  readonly workerStore: SubagentWorkerStore
  readonly fileLeases: FileLeaseRegistry
  readonly getWorkerTaint: () => ProgramTaintSummary
  readonly observeWorkerTaint: (summary: ProgramTaintSummary) => void
  readonly rootEvidence?: SubagentRootEvidence
}

function observeExecutionTaint(
  call: ToolCall,
  execution: ToolExecution,
  options: DelegateTaskToolOptions,
  observeTaint: (summary: ProgramTaintSummary) => void
): void {
  if (execution.result.isError) return
  if (
    call.toolName === 'Read' ||
    call.toolName === 'Grep' ||
    call.toolName === 'SearchMemory' ||
    call.toolName === 'ReadToolResult'
  ) {
    observeTaint({ privateDataRead: true, untrustedExternalIngested: false })
    return
  }
  if (call.toolName === 'CallMcpTool') {
    const parsed = McpCallArgsSchema.safeParse(call.input)
    const annotations = parsed.success
      ? lookupMcpAnnotations(parsed.data.serverId, parsed.data.tool, options)
      : undefined
    if (annotations?.openWorldHint === false) {
      observeTaint({ privateDataRead: true, untrustedExternalIngested: false })
    } else {
      observeTaint({ privateDataRead: false, untrustedExternalIngested: true })
    }
    return
  }
  if (call.toolName === 'Bash') {
    const parsed = BashCommandInputSchema.safeParse(call.input)
    if (parsed.success) {
      const direction = extractBashNetworkDirection(parsed.data.command)
      const ingestedExternal = direction === 'inbound' || direction === 'both'
      const readLocal = !isZeroLocalReadBashCommand(parsed.data.command)
      if (readLocal || ingestedExternal) {
        observeTaint({ privateDataRead: readLocal, untrustedExternalIngested: ingestedExternal })
      }
    } else {
      observeTaint({ privateDataRead: true, untrustedExternalIngested: false })
    }
  }
}

function createEnforcedChildDispatcher(
  baseChildRegistry: ToolRegistry,
  allowedToolNames: readonly string[],
  workerObservations: TurnObservations,
  mcpGate: SubagentMcpGate | undefined,
  options: DelegateTaskToolOptions,
  dispatcherContext: ChildDispatcherContext
): EnforcedChildDispatcher {
  const allowedSet = new Set(allowedToolNames)
  const extraTools: RegisteredAgentTool[] = []
  const extraNames = new Set<string>()

  const classifyMcpTool: ToolProgramOptions['classifyMcpTool'] = (
    serverId,
    toolName
  ): McpToolClassification | undefined => {
    const annotations = lookupMcpAnnotations(serverId, toolName, options)
    if (!annotations) return undefined
    return {
      readOnly: annotations.readOnlyHint === true,
      idempotent: annotations.idempotentHint === true,
      openWorld: annotations.openWorldHint !== false
    }
  }

  // Bind worker-scoped ReadToolResult, RunToolProgram, and nested DelegateTask ONLY when
  // present in the parent-intersected allowed toolset (preserving monotonic attenuation).
  if (allowedSet.has('ReadToolResult')) {
    extraTools.push(registerTool(createReadToolResult(workerObservations)))
    extraNames.add('ReadToolResult')
  }
  if (allowedSet.has('RunToolProgram')) {
    const programReads = baseChildRegistry.withActiveTools(
      ['Read', 'Glob', 'Grep'].filter((name) => allowedSet.has(name))
    )
    const programOptions: ToolProgramOptions = {
      classifyMcpTool,
      getInitialTaint: dispatcherContext.getWorkerTaint,
      onTaintObserved: dispatcherContext.observeWorkerTaint
    }
    extraTools.push(registerTool(createToolProgram(() => programReads, programOptions)))
    extraNames.add('RunToolProgram')
  }
  if (
    allowedSet.has('DelegateTask') &&
    dispatcherContext.childCanDelegate &&
    dispatcherContext.profile.canDelegate !== undefined &&
    dispatcherContext.profile.canDelegate !== false
  ) {
    const nestedMaxDepth = Math.min(
      dispatcherContext.effectiveMaxDepth,
      dispatcherContext.profile.canDelegate.maxDepth
    )
    const nestedDelegateOptions: DelegateTaskToolOptions = {
      provider: dispatcherContext.workerProvider,
      parentRegistry: baseChildRegistry,
      parentPermissionMode: dispatcherContext.effectivePermissionMode,
      currentDepth: dispatcherContext.delegationDepth,
      maxDelegationDepth: nestedMaxDepth,
      callerCanDelegate: dispatcherContext.profile.canDelegate,
      profiles: options.profiles,
      replaceBuiltInProfiles: options.replaceBuiltInProfiles,
      resolveProvider: options.resolveProvider,
      parentModelKey: dispatcherContext.workerModelKey ?? options.parentModelKey,
      projectInstructions: options.projectInstructions,
      cacheRetention: options.cacheRetention,
      allowFork: options.allowFork,
      dontAsk: options.dontAsk,
      telemetry: dispatcherContext.workerTelemetry,
      workerStore: dispatcherContext.workerStore,
      onSpillArtifact: options.onSpillArtifact,
      parentObservations: workerObservations,
      mcpToolCatalog: options.mcpToolCatalog,
      resolveMcpToolAnnotations: options.resolveMcpToolAnnotations,
      getInitialTaint: dispatcherContext.getWorkerTaint,
      onTaintObserved: dispatcherContext.observeWorkerTaint,
      worktreePool: options.worktreePool,
      fileLeases: dispatcherContext.fileLeases,
      patchTransaction: options.patchTransaction,
      runWritableWorker: options.runWritableWorker,
      onBeforeDelegate: options.onBeforeDelegate,
      onAfterDelegate: options.onAfterDelegate,
      rootEvidence: dispatcherContext.rootEvidence,
      getRootEvidence: options.getRootEvidence,
      createWorkerId: options.createWorkerId
    }
    extraTools.push(registerTool(createDelegateTaskTool(nestedDelegateOptions)))
    extraNames.add('DelegateTask')
  }

  // Inherit attenuated options (cwd, interceptors, onAuthorizationDecision, permissionMode,
  // isolated SessionApprovalRules) instead of constructing an unguarded empty ToolRegistry.
  const extraRegistry = baseChildRegistry.createBoundRegistry(extraTools, {
    permissionMode: dispatcherContext.effectivePermissionMode,
    sessionRules: new SessionApprovalRules(),
    dontAsk: options.dontAsk
  })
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
        for (const execution of settled) {
          observeExecutionTaint(call, execution, options, dispatcherContext.observeWorkerTaint)
        }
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
  if (result.appliedFiles !== undefined) details.appliedFiles = [...result.appliedFiles]
  if (result.patchCommitted !== undefined) details.patchCommitted = result.patchCommitted
  if (result.patchRolledBack !== undefined) details.patchRolledBack = result.patchRolledBack
  if (result.error !== undefined) details.error = result.error
  return details
}

/**
 * Programmable Role-Based Child Agent tool (`DelegateTask`) supporting built-in and custom
 * profiles, hard delegation depth bounds (`MAX_DELEGATION_DEPTH = 4`), monotonic permission
 * and toolset attenuation, isolated writable worktrees with exclusive file leases and atomic
 * patch transactions, isolated vs warm-fork KV-cache routing, bounded resumable worker LRU
 * (`MAX_RESUMABLE_WORKERS = 8`), Waggle CAS `artifactHandle` spillover (> 8 KiB), outbound and
 * return handoff hooks, and validated JSON output with 1 automatic repair retry.
 */
function createDelegateTaskTool(options: DelegateTaskToolOptions) {
  const profiles = mergeProfiles(options.profiles, options.replaceBuiltInProfiles)
  const workerStore = options.workerStore ?? new SubagentWorkerStore(MAX_RESUMABLE_WORKERS)
  const fileLeases = options.fileLeases ?? new FileLeaseRegistry()
  const currentDepth = options.currentDepth ?? 0
  const effectiveMaxDepth = resolveEffectiveMaxDelegationDepth(
    options.maxDelegationDepth,
    options.callerCanDelegate
  )
  const parentPermissionMode: PermissionMode = options.parentPermissionMode ?? 'default'
  const cacheRetention: CacheRetention = options.cacheRetention ?? 'short'
  const createWorkerId =
    options.createWorkerId ?? ((role: string) => `wrk_${role}_${randomUUID().slice(0, 8)}`)
  const availableRoleList = [...profiles.keys()].map((id) => `'${id}'`).join(', ')

  return defineAgentTool({
    name: 'DelegateTask',
    description: `Delegate a focused subtask to a role-specialized child subagent (available roles: ${availableRoleList}), or resume a previous worker via resumeWorkerId + followUp. Enforces strict delegation depth limits (<= 4), monotonic permission/toolset attenuation, isolated worktrees + exclusive ownedPaths leases for writable roles, isolated or warm-fork KV-cache routing, Waggle CAS spillover for outputs > 8 KiB, and optional validated JSON output.`,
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
        const resumeProfile = findSubagentProfile(profiles, existing.role)
        if (!resumeProfile) {
          return {
            message: `Unknown subagent role "${existing.role}" for worker "${input.resumeWorkerId}".`
          }
        }
        const { allowedTools } = resolveChildAllowedTools(
          options.parentRegistry,
          resumeProfile,
          existing.delegationDepth,
          effectiveMaxDepth
        )
        if (allowedTools.length === 0) {
          return {
            message: `Subagent role "${resumeProfile.id}" has no tools authorized by the parent toolset.`
          }
        }
        if (hasMutatingSubagentTool(allowedTools)) {
          const writableCheck = checkWritableRolePreconditions(
            resumeProfile.id,
            input.ownedPaths ?? existing.ownedPaths,
            options
          )
          if (!writableCheck.ok) {
            return { message: writableCheck.message }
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

      const { allowedTools } = resolveChildAllowedTools(
        options.parentRegistry,
        profile,
        currentDepth + 1,
        effectiveMaxDepth
      )
      if (allowedTools.length === 0) {
        return {
          message: `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
        }
      }

      if (hasMutatingSubagentTool(allowedTools)) {
        const writableCheck = checkWritableRolePreconditions(profile.id, input.ownedPaths, options)
        if (!writableCheck.ok) {
          return { message: writableCheck.message }
        }
      }

      return null
    },
    async execute(input, context) {
      context.signal.throwIfAborted()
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

      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let acquiredFileLeases = false
      let worktreeLease: WorktreeLease | undefined
      let shouldCleanupWorktree = true

      try {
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
        const { allowedTools, childCanDelegate } = resolveChildAllowedTools(
          options.parentRegistry,
          profile,
          delegationDepth,
          effectiveMaxDepth
        )
        if (allowedTools.length === 0) {
          throw new ToolValidationError(
            `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
          )
        }

        const isWritable = hasMutatingSubagentTool(allowedTools)
        let effectiveOwnedPaths: readonly string[] | undefined =
          input.ownedPaths ?? existingSnapshot?.ownedPaths
        const effectiveVerifyCommand = input.verifyCommand ?? existingSnapshot?.verifyCommand
        let mainCwd = options.parentRegistry.cwd

        if (isWritable) {
          const writableCheck = checkWritableRolePreconditions(
            profile.id,
            effectiveOwnedPaths,
            options
          )
          if (!writableCheck.ok) {
            throw new ToolValidationError(writableCheck.message)
          }
          effectiveOwnedPaths = writableCheck.paths
          mainCwd = writableCheck.mainCwd
        }

        // Host-side root evidence passed ONLY to handoff hooks, NEVER into worker prompt messages.
        const rootEvidence = options.getRootEvidence?.() ?? options.rootEvidence
        let promptText = isResume ? (input.followUp ?? input.task ?? '') : (input.task ?? '')

        if (options.onBeforeDelegate) {
          const beforeContext: SubagentBeforeDelegateContext = {
            workerId,
            role: profile.id,
            profile,
            parentToolCallId: context.toolCallId,
            task: promptText,
            isResume,
            delegationDepth,
            allowedTools,
            permissionMode: effectivePermissionMode,
            isWritable,
            ownedPaths: effectiveOwnedPaths,
            verifyCommand: effectiveVerifyCommand,
            rootEvidence,
            signal: context.signal
          }
          let beforeDecision: SubagentBeforeDelegateDecision | void
          try {
            beforeDecision = await options.onBeforeDelegate(beforeContext)
          } catch (error) {
            if (context.signal.aborted) throw error
            throw new ToolInterceptorBlockedError(
              error instanceof Error
                ? `Delegation blocked by onBeforeDelegate hook: ${error.message}`
                : 'Delegation blocked by onBeforeDelegate hook.'
            )
          }
          context.signal.throwIfAborted()
          if (beforeDecision?.action === 'block') {
            throw new ToolInterceptorBlockedError(
              beforeDecision.reason || 'Delegation blocked by onBeforeDelegate hook.'
            )
          }
          if (beforeDecision?.action === 'modify') {
            if (beforeDecision.task !== undefined) {
              const trimmedTask = beforeDecision.task.trim()
              if (trimmedTask) promptText = trimmedTask
            }
            if (beforeDecision.ownedPaths !== undefined) {
              const rechecked = validateOwnedPathsList(beforeDecision.ownedPaths, profile.id)
              if (!rechecked.ok) {
                throw new ToolInterceptorBlockedError(rechecked.message)
              }
              effectiveOwnedPaths = rechecked.paths
            }
          }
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

        timer = setTimeout(() => controller.abort(), profile.timeoutMs)
        const signal = AbortSignal.any([context.signal, controller.signal])

        const forkPrefixTokens =
          forkPrefix.length > 0
            ? estimatePreparedContextTokens(forkPrefix, []).estimatedInputTokens
            : 0
        const effectiveBudget =
          effectiveContextMode === 'fork'
            ? Math.max(profile.maxInputTokens, forkInputBudgetTokens ?? 128_000)
            : profile.maxInputTokens

        const boundedProvider = boundedSubagentProvider(workerProvider)
        const workerTelemetry = options.telemetry
          ? createChildTelemetryContext(
              options.telemetry,
              `delegate-task:${profile.id}:${workerId}`
            )
          : undefined
        const sharedPrefixKey = `subagent-${profile.id}-${workerId}`

        const initialTaint = options.getInitialTaint?.()
        let workerPrivateDataRead = Boolean(initialTaint?.privateDataRead)
        let workerUntrustedExternal = Boolean(initialTaint?.untrustedExternalIngested)
        const getWorkerTaint = (): ProgramTaintSummary => ({
          privateDataRead: workerPrivateDataRead,
          untrustedExternalIngested: workerUntrustedExternal
        })
        const observeWorkerTaint = (summary: ProgramTaintSummary): void => {
          workerPrivateDataRead = workerPrivateDataRead || summary.privateDataRead
          workerUntrustedExternal = workerUntrustedExternal || summary.untrustedExternalIngested
          if (summary.privateDataRead || summary.untrustedExternalIngested) {
            options.onTaintObserved?.({
              privateDataRead: workerPrivateDataRead,
              untrustedExternalIngested: workerUntrustedExternal
            })
          }
        }

        const runWorkerLoop = async (
          baseChildRegistry: ToolRegistry
        ): Promise<WritableWorkerLoopOutcome> => {
          const dispatcher = createEnforcedChildDispatcher(
            baseChildRegistry,
            allowedTools,
            workerObservations,
            profile.mcpGate,
            options,
            {
              profile,
              effectivePermissionMode,
              delegationDepth,
              effectiveMaxDepth,
              childCanDelegate,
              workerProvider,
              workerModelKey,
              workerTelemetry,
              workerStore,
              fileLeases,
              getWorkerTaint,
              observeWorkerTaint,
              rootEvidence
            }
          )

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
                  return {
                    status: 'failed',
                    error: 'Invalid JSON output after repair retry.',
                    finalReport:
                      'Subagent returned malformed JSON after one automatic repair retry.',
                    latestWorkerHistory,
                    invocationSteps,
                    invocationUsage
                  }
                }
                finalReport = JSON.stringify(structuredOutput)
              } else if (structuredOutput !== undefined) {
                finalReport = JSON.stringify(structuredOutput)
              }
            }

            return {
              status: 'completed',
              finalReport,
              structuredOutput,
              latestWorkerHistory,
              invocationSteps,
              invocationUsage
            }
          } catch (error) {
            if (context.signal.aborted) {
              context.signal.throwIfAborted()
            }
            const timedOut = controller.signal.aborted
            const reason = timedOut
              ? `The subagent "${profile.id}" timed out after ${profile.timeoutMs}ms.`
              : error instanceof StepLimitError
                ? `The subagent "${profile.id}" reached its step limit (${profile.maxSteps}).`
                : error instanceof SubagentWorkerError
                  ? error.message
                  : error instanceof Error
                    ? error.message
                    : 'The subagent failed unexpectedly.'
            return {
              status: timedOut ? 'timeout' : 'failed',
              error: reason,
              latestWorkerHistory,
              invocationSteps,
              invocationUsage
            }
          }
        }

        const buildChildRegistry = (
          cwdOverride?: string,
          extraInterceptors?: ToolInterceptors,
          toolOverrides?: readonly RegisteredAgentTool[]
        ): ToolRegistry => {
          if (options.createChildRegistry) {
            const request: ChildRegistryRequest = {
              workerId,
              role: profile.id,
              parentToolCallId: context.toolCallId,
              allowedTools,
              permissionMode: effectivePermissionMode,
              profile,
              delegationDepth,
              cwd: cwdOverride,
              interceptors: extraInterceptors
            }
            return options.createChildRegistry(request)
          }
          return options.parentRegistry.createAttenuatedChild(allowedTools, {
            cwd: cwdOverride,
            permissionMode: effectivePermissionMode,
            workerId,
            role: profile.id,
            parentToolCallId: context.toolCallId,
            interceptors: extraInterceptors,
            toolOverrides,
            dontAsk: options.dontAsk
          })
        }

        emitProgress(isResume ? 'resumed' : 'started')

        let loopOutcome: WritableWorkerLoopOutcome
        let patchResult: PatchTransactionResult | undefined

        if (!isWritable) {
          const baseChildRegistry = buildChildRegistry()
          loopOutcome = await runWorkerLoop(baseChildRegistry)
        } else if (options.runWritableWorker) {
          const writableRequest: WritableWorkerExecutionRequest = {
            workerId,
            role: profile.id,
            parentToolCallId: context.toolCallId,
            mainCwd,
            profile,
            allowedTools,
            permissionMode: effectivePermissionMode,
            ownedPaths: effectiveOwnedPaths ?? [],
            verifyCommand: effectiveVerifyCommand,
            delegationDepth,
            signal,
            runInWorktree: async ({ worktreePath, interceptors, childRegistry }) => {
              const trimmedWorktree = worktreePath.trim()
              if (!trimmedWorktree || resolve(trimmedWorktree) === resolve(mainCwd)) {
                throw new SubagentWorkerError(
                  `Refusing to execute writable subagent "${profile.id}" against shared main workspace "${mainCwd}".`
                )
              }
              const baseChildRegistry =
                childRegistry ?? buildChildRegistry(trimmedWorktree, interceptors)
              if (resolve(baseChildRegistry.cwd) === resolve(mainCwd)) {
                throw new SubagentWorkerError(
                  `Refusing to execute writable subagent "${profile.id}" because child registry cwd matches main workspace "${mainCwd}".`
                )
              }
              return runWorkerLoop(baseChildRegistry)
            }
          }
          try {
            const writableExecution = await options.runWritableWorker(writableRequest)
            loopOutcome = writableExecution.outcome
            patchResult = writableExecution.patchResult
          } catch (error) {
            if (context.signal.aborted) {
              context.signal.throwIfAborted()
            }
            const reason =
              error instanceof Error
                ? error.message
                : `Writable subagent "${profile.id}" failed during isolated worktree execution.`
            loopOutcome = {
              status: controller.signal.aborted ? 'timeout' : 'failed',
              error: reason,
              latestWorkerHistory: messages,
              invocationSteps: 0,
              invocationUsage: emptyAggregatedUsage()
            }
          }
        } else if (options.worktreePool) {
          const leaseResult = fileLeases.tryAcquire(workerId, effectiveOwnedPaths ?? [])
          if (!leaseResult.acquired) {
            loopOutcome = {
              status: 'failed',
              error: leaseResult.reason,
              latestWorkerHistory: messages,
              invocationSteps: 0,
              invocationUsage: emptyAggregatedUsage()
            }
          } else {
            acquiredFileLeases = true
            let acquireFailureReason: string | undefined
            try {
              worktreeLease = await options.worktreePool.acquire(workerId)
            } catch (error) {
              if (context.signal.aborted) {
                context.signal.throwIfAborted()
              }
              acquireFailureReason =
                error instanceof Error
                  ? `Worktree isolation failed for writable subagent "${profile.id}": ${error.message}. Refusing to run against shared main workspace.`
                  : `Worktree isolation failed for writable subagent "${profile.id}". Refusing to run against shared main workspace.`
            }

            if (!worktreeLease) {
              loopOutcome = {
                status: 'failed',
                error:
                  acquireFailureReason ??
                  `Worktree isolation failed for writable subagent "${profile.id}". Refusing to run against shared main workspace.`,
                latestWorkerHistory: messages,
                invocationSteps: 0,
                invocationUsage: emptyAggregatedUsage()
              }
            } else if (resolve(worktreeLease.worktreePath) === resolve(worktreeLease.mainCwd)) {
              loopOutcome = {
                status: 'failed',
                error: `Refusing to execute writable subagent "${profile.id}" because acquired worktree path matches main workspace.`,
                latestWorkerHistory: messages,
                invocationSteps: 0,
                invocationUsage: emptyAggregatedUsage()
              }
            } else {
              signal.throwIfAborted()
              const writableGuards = composeRegistryInterceptors(
                createFileLeaseInterceptor(fileLeases, workerId, worktreeLease.worktreePath),
                createBulkheadGuardInterceptor()
              )
              const worktreeToolOverrides: RegisteredAgentTool[] = []
              if (allowedTools.includes('Bash')) {
                const workerBashOps = createWorktreeWorkerBashOperations(
                  worktreeLease.worktreePath,
                  options.worktreeBash
                )
                worktreeToolOverrides.push(
                  registerTool(createBashTool({ operations: workerBashOps }))
                )
              }
              const baseChildRegistry = buildChildRegistry(
                worktreeLease.worktreePath,
                writableGuards,
                worktreeToolOverrides.length > 0 ? worktreeToolOverrides : undefined
              )
              if (resolve(baseChildRegistry.cwd) === resolve(worktreeLease.mainCwd)) {
                loopOutcome = {
                  status: 'failed',
                  error: `Refusing to execute writable subagent "${profile.id}" because child registry cwd matches main workspace.`,
                  latestWorkerHistory: messages,
                  invocationSteps: 0,
                  invocationUsage: emptyAggregatedUsage()
                }
              } else {
                loopOutcome = await runWorkerLoop(baseChildRegistry)
              }
              if (loopOutcome.status === 'completed') {
                context.signal.throwIfAborted()
                const patchInput: ExecutePatchTransactionInput = {
                  mainCwd: worktreeLease.mainCwd,
                  worktreePath: worktreeLease.worktreePath,
                  baseFileHashes: worktreeLease.baseFileHashes,
                  ownedPaths: effectiveOwnedPaths,
                  verifyCommand: effectiveVerifyCommand,
                  verifyTimeoutMs: options.patchTransaction?.verifyTimeoutMs,
                  verifySandboxMode: options.patchTransaction?.verifySandboxMode,
                  verifySandboxFailClosed: options.patchTransaction?.verifySandboxFailClosed,
                  verifyDenyNetwork: options.patchTransaction?.verifyDenyNetwork,
                  gitExecutable: options.patchTransaction?.gitExecutable,
                  runVerifyCommand: options.patchTransaction?.runVerifyCommand,
                  scenarioId: `delegate-task:${profile.id}:${workerId}`
                }
                patchResult = await executePatchTransaction(patchInput)
                if (context.signal.aborted) {
                  context.signal.throwIfAborted()
                }
                if (!patchResult.committed) {
                  if (options.patchTransaction?.preserveWorktreeOnPatchFailure === true) {
                    shouldCleanupWorktree = false
                  }
                  loopOutcome = {
                    status: 'failed',
                    error: patchResult.reason,
                    finalReport: patchResult.reason,
                    latestWorkerHistory: loopOutcome.latestWorkerHistory,
                    invocationSteps: loopOutcome.invocationSteps,
                    invocationUsage: loopOutcome.invocationUsage
                  }
                }
              }
            }
          }
        } else {
          throw new ToolValidationError(
            `Writable subagent role "${profile.id}" requires isolated worktree execution.`
          )
        }

        context.signal.throwIfAborted()

        const cumulativeUsage = existingSnapshot
          ? mergeAggregatedUsage(existingSnapshot.usage, loopOutcome.invocationUsage)
          : loopOutcome.invocationUsage
        const cumulativeSteps = (existingSnapshot?.stepsUsed ?? 0) + loopOutcome.invocationSteps

        let result: DelegateTaskResult
        let rawReportForHook: string | undefined

        if (loopOutcome.status === 'completed') {
          const finalReport = loopOutcome.finalReport ?? ''
          rawReportForHook = finalReport

          // Persist updated worker state into bounded session LRU for future resumption.
          const nowTs = Date.now()
          const snapshotToSave: MutableResumableWorkerSnapshot = {
            workerId,
            role: profile.id,
            effectiveContextMode,
            forkPrefix,
            messages: structuredClone([...loopOutcome.latestWorkerHistory]),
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
          if (effectiveOwnedPaths !== undefined) {
            snapshotToSave.ownedPaths = [...effectiveOwnedPaths]
          }
          if (effectiveVerifyCommand !== undefined) {
            snapshotToSave.verifyCommand = effectiveVerifyCommand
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

          result = {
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
          if (loopOutcome.structuredOutput !== undefined) {
            result.structuredOutput = loopOutcome.structuredOutput
          }
          if (forkFallbackReason !== undefined) result.forkFallbackReason = forkFallbackReason
          if (patchResult?.committed) {
            result.appliedFiles = [...patchResult.appliedFiles]
            result.patchCommitted = true
            result.patchRolledBack = false
          }
        } else {
          const reason = loopOutcome.error ?? 'The subagent failed unexpectedly.'
          result = {
            workerId,
            role: profile.id,
            status: loopOutcome.status,
            summary: loopOutcome.finalReport ?? reason,
            usage: toSubagentUsage(cumulativeUsage),
            stepsUsed: cumulativeSteps,
            delegationDepth,
            effectiveContextMode,
            resumed: isResume,
            error: reason
          }
          if (forkFallbackReason !== undefined) result.forkFallbackReason = forkFallbackReason
          if (patchResult && !patchResult.committed) {
            result.patchCommitted = false
            result.patchRolledBack = patchResult.rolledBack
          }
        }

        if (options.onAfterDelegate) {
          const afterContext: SubagentAfterDelegateContext = {
            workerId,
            role: profile.id,
            profile,
            parentToolCallId: context.toolCallId,
            task: promptText,
            isResume,
            delegationDepth,
            allowedTools,
            isWritable,
            ownedPaths: effectiveOwnedPaths,
            result,
            rawReport: rawReportForHook,
            rootEvidence,
            signal: context.signal
          }
          let afterDecision: SubagentAfterDelegateDecision | void
          try {
            afterDecision = await options.onAfterDelegate(afterContext)
          } catch (error) {
            if (context.signal.aborted) throw error
            throw new ToolInterceptorBlockedError(
              error instanceof Error
                ? `Subagent return blocked by onAfterDelegate hook: ${error.message}`
                : 'Subagent return blocked by onAfterDelegate hook.'
            )
          }
          context.signal.throwIfAborted()
          if (afterDecision?.action === 'block') {
            emitProgress('failed')
            throw new ToolInterceptorBlockedError(
              afterDecision.reason || 'Subagent return blocked by onAfterDelegate hook.'
            )
          }
          if (afterDecision?.action === 'redact') {
            result.summary = afterDecision.summary
            delete result.artifactHandle
            delete result.structuredOutput
          }
        }

        emitProgress(result.status)
        return {
          output: JSON.stringify(result),
          details: buildResultDetails(result)
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        controller.abort()
        if (acquiredFileLeases) {
          fileLeases.release(workerId)
        }
        if (
          worktreeLease &&
          options.worktreePool &&
          (shouldCleanupWorktree || context.signal.aborted)
        ) {
          await options.worktreePool.cleanup(workerId).catch(() => {})
        }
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
  type SubagentAfterDelegateContext,
  type SubagentAfterDelegateDecision,
  type SubagentArtifactSpillMeta,
  type SubagentBeforeDelegateContext,
  type SubagentBeforeDelegateDecision,
  type SubagentPatchTransactionOptions,
  type SubagentRootEvidence,
  type WritableWorkerExecutionRequest,
  type WritableWorkerExecutionResult,
  type WritableWorkerLoopOutcome,
  type WritableWorkerRunInput
}
