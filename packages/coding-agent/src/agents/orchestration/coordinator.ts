import { randomUUID } from 'node:crypto'
import { createChildTelemetryContext, TextGeneration } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProviderMessage,
  ChatProviderTool,
  ThinkingSelection
} from '@mico/ai-providers'
import {
  attenuateApprovalMode,
  attenuateSandboxMode,
  BUILTIN_SUBAGENT_PROFILES,
  canDelegateAtDepth,
  hasMutatingSubagentTool,
  intersectAllowedTools,
  MAX_DELEGATION_DEPTH,
  MAX_OWNED_PATHS,
  resolveEffectiveMaxDelegationDepth,
  type ApprovalMode,
  type SandboxMode,
  type SendAgentInput,
  type SpawnAgentSpec,
  type SubagentContextMode,
  type SubagentEventRecord,
  type SubagentForkFallbackReason,
  type SubagentMergeMode,
  type SubagentOutputFormat,
  type SubagentPremise,
  type SubagentProfile,
  type SubagentRoleId,
  type SubagentRunRecord,
  type SubagentRunState,
  type SubagentWorktreeInfo,
  type WaitAgentsInput
} from '@mico/protocol'
import { SubagentOwnedPathSchema } from '@mico/protocol/schemas'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { TurnObservations } from '../../context/observations'
import type { SubagentEventSink } from '../../ports/subagent-events'
import type {
  AgentCallContext,
  AgentOrchestrationPort,
  DiscardWorktreeResult,
  InspectWorktreeDiffRequest,
  MergeWorktreeRequest,
  MergeWorktreeResult,
  SpawnAgentRequest,
  StopAgentRequest,
  SubagentSendResult,
  SubagentSpawnEntryResult,
  SubagentSpawnResult,
  SubagentStopResult,
  SubagentWaitResult,
  SubagentWorktreeDiffResult
} from '../../ports/subagent-orchestrator'
import type {
  ListSubagentRunsFilter,
  SubagentRunStorePort,
  SubagentWorkerHistorySnapshot
} from '../../ports/subagent-run-store'
import type { IfcTaintFlags } from '../../governance/policy/ifc-sink-policy'
import {
  ToolValidationError,
  type RegisteredAgentTool,
  type ToolOperation
} from '../../tools/contract'
import { ToolInterceptorBlockedError } from '../../tools/registry'
import { getPathProtectionTier } from '../../workspace/fs/path-policy'
import { FileLeaseRegistry, normalizeWorkspaceRelativePath } from '../isolation/file-leases'
import { inspectWorktreeDiff } from '../isolation/worktree-pool'
import { SubagentBudgetGuard, SubagentTurnBudget } from './budget-guard'
import { createParallelChildDispatcher } from './child-dispatch'
import {
  computeForkPrefixDigest,
  createForkStaggerPlan,
  defaultAbortableDelay,
  type ForkStaggerSlot
} from './fork-stagger'
import { InMemorySubagentRunStore } from './memory-store'
import {
  buildPremiseVerdictInstructions,
  extractRequiredMemoryPremises,
  formatStructuredPremises,
  validateSubagentPremises
} from './premise-guard'
import { runUnifiedSubagent } from './runner'
import { createSubagentTools } from './tools'
import {
  createActiveWorkerSemaphore,
  DEFAULT_MAX_ACTIVE_WORKERS,
  DEFAULT_MAX_DELEGATION_DEPTH,
  DEFAULT_MAX_OUTPUT_TOKENS,
  emptySubagentUsage,
  isSettledSubagentState,
  mergeTaintSummary,
  type LiveSubagentHandle,
  type SharedOrchestrationTreeState,
  type SteeringMessageItem,
  type SubagentBudgetConfig,
  type SubagentCoordinatorOptions,
  type SubagentForkContext,
  type SubagentRunOutcome
} from './types'
import { runWritableSubagent } from './writable-runner'

const ORCHESTRATION_TOOL_NAMES = ['SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent'] as const

// All turns and descendants share the gap between reservation and live handle registration.
const pendingLaunches = new WeakMap<SharedOrchestrationTreeState, Set<Promise<void>>>()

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

function findProfile(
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

function buildSettledForkPrefix(messages: readonly ChatProviderMessage[]): ChatProviderMessage[] {
  const cloned = structuredClone([...messages])
  const last = cloned.at(-1)
  if (last?.role === 'assistant' && last.parts.some((part) => part.type === 'tool-call')) {
    cloned.pop()
  }
  return cloned
}

function validateOwnedPaths(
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

function buildIsolatedSystemPrompt(
  profile: SubagentProfile,
  outputFormat: SubagentOutputFormat,
  requirePremiseVerdicts: boolean,
  maxSteps: number
): string {
  const extra = buildPremiseVerdictInstructions(requirePremiseVerdicts, outputFormat)
  const extraSuffix = extra ? `\n${extra}` : ''
  return `[Subagent Role: ${profile.name} (${profile.id})]\n${profile.instructions}\nUse at most ${profile.maxToolCalls} tool calls across ${maxSteps} steps.${extraSuffix}`
}

function workerLimit(host: number | undefined, role: number, requested: number): number {
  return host && host > 0 ? Math.min(host, role, requested) : requested
}

function buildForkTaskPrefix(
  profile: SubagentProfile,
  allowedTools: readonly string[],
  outputFormat: SubagentOutputFormat,
  requirePremiseVerdicts: boolean
): string {
  const extra = buildPremiseVerdictInstructions(requirePremiseVerdicts, outputFormat)
  const extraLine = extra ? `\n${extra}` : ''
  return `[Forked subagent role: ${profile.name} (${profile.id})]\n${profile.instructions}\nAuthorized tools for this worker: ${allowedTools.join(', ')}. Any call to another tool will be denied.${extraLine}\n\nTask:\n`
}

function emitEventSafe(
  sink: SubagentEventSink | undefined,
  event: Parameters<SubagentEventSink['emit']>[0]
): void {
  if (!sink) return
  try {
    sink.emit(event)
  } catch {
    // Best-effort observer.
  }
}

interface ResolvedChildTools {
  readonly allowedTools: string[]
  readonly childCanDelegate: boolean
}

interface ForkContextResolution {
  readonly forkContext?: SubagentForkContext
  readonly fallbackReason?: SubagentForkFallbackReason
}

interface PreparedLaunchSpec {
  readonly index: number
  readonly runId: string
  readonly workerId: string
  readonly profile: SubagentProfile
  readonly spec: SpawnAgentSpec
  readonly promptText: string
  readonly effectiveTaskText: string
  readonly allowedTools: readonly string[]
  readonly childCanDelegate: boolean
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly mergeMode: SubagentMergeMode
  readonly verifyCommand?: string
  readonly outputFormat: SubagentOutputFormat
  readonly effectiveContextMode: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly forkPrefix: readonly ChatProviderMessage[]
  readonly forkPrefixTokens: number
  readonly forkPrefixDigest?: string
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly forkInputBudgetTokens?: number
  readonly effectiveApprovalMode: ApprovalMode
  readonly effectiveSandboxMode: SandboxMode
  readonly budget: SubagentBudgetConfig
  readonly workerProvider: SubagentCoordinatorOptions['provider']
  readonly workerModelKey?: string
  readonly workerThinkingEffort: ThinkingSelection
  readonly initialMessages: readonly ChatProviderMessage[]
}

/**
 * Clean-slate unified multi-agent orchestration coordinator implementing `AgentOrchestrationPort`.
 * Enforces delegation depth bounds (default 2, hard cap 4), global active-worker concurrency
 * semaphore across the entire delegation tree, foreground / background / foreground-to-background
 * promotion, 5s fork staggering, mid-run steering, full-history durable resume, isolated worktrees
 * with manual or auto merge, dual-boundary handoff hooks, and clean host-shutdown draining.
 */
class SubagentCoordinator implements AgentOrchestrationPort {
  readonly #options: SubagentCoordinatorOptions
  readonly #profiles: ReadonlyMap<string, SubagentProfile>
  readonly #runStore: SubagentRunStorePort
  readonly #eventSink?: SubagentEventSink
  readonly #treeState: SharedOrchestrationTreeState
  readonly #turnBudget: SubagentTurnBudget
  readonly #currentDepth: number
  readonly #effectiveMaxDepth: number
  readonly #parentApprovalMode: ApprovalMode
  readonly #parentSandboxMode: SandboxMode
  readonly #cacheRetention: CacheRetention
  readonly #textGeneration: TextGeneration
  readonly #now: () => number
  readonly #delay: NonNullable<SubagentCoordinatorOptions['delay']>
  readonly #createRunId: (role: SubagentRoleId) => string
  readonly #createWorkerId: (role: SubagentRoleId) => string

  constructor(
    options: SubagentCoordinatorOptions,
    turnBudget = new SubagentTurnBudget(options.turnLimits)
  ) {
    this.#options = options
    this.#turnBudget = turnBudget
    this.#profiles = mergeProfiles(options.profiles, options.replaceBuiltInProfiles)
    this.#runStore = options.runStore ?? new InMemorySubagentRunStore()
    this.#eventSink = options.eventSink
    this.#currentDepth = options.currentDepth ?? 0
    this.#effectiveMaxDepth = resolveEffectiveMaxDelegationDepth(
      options.maxDelegationDepth ?? DEFAULT_MAX_DELEGATION_DEPTH,
      options.callerCanDelegate
    )
    this.#parentApprovalMode = attenuateApprovalMode(
      options.parentRegistry.approvalMode,
      options.parentApprovalMode
    )
    const parentSandboxMode = attenuateSandboxMode(
      options.parentRegistry.sandboxPosture?.mode ?? 'workspace-write',
      options.parentSandboxMode
    )
    this.#parentSandboxMode = attenuateSandboxMode(
      parentSandboxMode,
      attenuateSandboxMode('workspace-write', options.worktreeBash?.sandboxMode)
    )
    this.#cacheRetention = options.cacheRetention ?? 'short'
    this.#textGeneration = options.textGeneration ?? new TextGeneration()
    this.#now = options.now ?? (() => Date.now())
    this.#delay = options.delay ?? defaultAbortableDelay
    this.#createRunId =
      options.createRunId ?? ((role: string) => `run_${role}_${randomUUID().slice(0, 8)}`)
    this.#createWorkerId =
      options.createWorkerId ?? ((role: string) => `wrk_${role}_${randomUUID().slice(0, 8)}`)

    this.#treeState = options.sharedTreeState ?? {
      semaphore: createActiveWorkerSemaphore(
        options.maxActiveWorkers ?? DEFAULT_MAX_ACTIVE_WORKERS
      ),
      liveHandles: new Map<string, LiveSubagentHandle>(),
      workerObservationsByRunId: new Map<string, TurnObservations>(),
      sessionAbortController: new AbortController(),
      fileLeases: options.fileLeases ?? new FileLeaseRegistry()
    }
  }

  get runStore(): SubagentRunStorePort {
    return this.#runStore
  }

  get activeWorkerCount(): number {
    return this.#treeState.semaphore.activeCount()
  }

  get maxActiveWorkers(): number {
    return this.#treeState.semaphore.maxActive
  }

  get currentDepth(): number {
    return this.#currentDepth
  }

  get effectiveMaxDepth(): number {
    return this.#effectiveMaxDepth
  }

  private reserveLaunches(runIds: readonly string[], signal?: AbortSignal): () => void {
    // Review can outlive either the parent request or the entire session.
    signal?.throwIfAborted()
    if (this.#treeState.sessionAbortController.signal.aborted) {
      throw new ToolValidationError('Subagent coordinator is draining and cannot launch workers.')
    }
    this.#turnBudget.reserve(runIds, this.#treeState.semaphore)

    const pending = pendingLaunches.get(this.#treeState) ?? new Set<Promise<void>>()
    pendingLaunches.set(this.#treeState, pending)
    const batch = Promise.withResolvers<void>()
    pending.add(batch.promise)
    let remaining = runIds.length
    // Promise.all can reject before other members finish creating their run records.
    return () => {
      if (--remaining === 0) {
        pending.delete(batch.promise)
        batch.resolve()
      }
    }
  }

  private resolveLaunchScope(spec: Pick<SpawnAgentSpec, 'role' | 'ownedPaths' | 'isolationMode'>) {
    const requestedRole = spec.role ?? 'explorer'
    const profile = findProfile(this.#profiles, requestedRole)
    if (!profile) {
      const available = [...this.#profiles.keys()].join(', ')
      throw new ToolValidationError(
        `Unknown subagent role "${requestedRole}". Available roles: ${available}.`
      )
    }

    const childDepth = this.#currentDepth + 1
    const { allowedTools, childCanDelegate } = this.resolveChildTools(profile, childDepth)
    if (allowedTools.length === 0) {
      throw new ToolValidationError(
        `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
      )
    }

    const isWritable = hasMutatingSubagentTool(allowedTools) || spec.isolationMode === 'worktree'
    let ownedPaths: readonly string[] | undefined
    if (isWritable) {
      const ownedCheck = validateOwnedPaths(spec.ownedPaths, profile.id)
      if (!ownedCheck.ok) {
        throw new ToolValidationError(ownedCheck.message)
      }
      if (!this.#options.worktreePool) {
        throw new ToolValidationError(
          `Writable subagent role "${profile.id}" requires isolated worktree execution (configure worktreePool). Refusing to run against shared main workspace.`
        )
      }
      const mainCwd = this.#options.parentRegistry.cwd
      if (!mainCwd || mainCwd.startsWith('(')) {
        throw new ToolValidationError(
          `Writable subagent role "${profile.id}" requires a concrete workspace directory.`
        )
      }
      ownedPaths = ownedCheck.paths
    }
    return { profile, childDepth, allowedTools, childCanDelegate, isWritable, ownedPaths }
  }

  spawnOperation(input: SpawnAgentRequest): ToolOperation {
    this.#turnBudget.assertAvailable(input.agents?.length ?? 1, this.#treeState.semaphore)
    const roles = new Set<string>()
    const paths = new Set<string>()
    for (const spec of input.agents ?? [input]) {
      const { profile, ownedPaths } = this.resolveLaunchScope(spec)
      if (!ownedPaths) continue
      roles.add(profile.id)
      for (const path of ownedPaths) paths.add(path)
    }
    return roles.size === 0
      ? { kind: 'read-only' }
      : { kind: 'delegate-writable', role: [...roles].join(', '), ownedPaths: [...paths] }
  }

  async sendOperation(runId: string): Promise<ToolOperation> {
    const live = this.#treeState.liveHandles.get(runId)
    const record = live?.getRecord() ?? (await this.#runStore.getRun(runId))
    if (!record || record.sessionId !== this.#options.sessionId) {
      throw new ToolValidationError(`Unknown subagent runId "${runId}".`)
    }
    if (!live && isSettledSubagentState(record.state)) {
      this.#turnBudget.assertAvailable(1, this.#treeState.semaphore)
    }
    const profile = findProfile(this.#profiles, record.role)
    if (!profile) return { kind: 'unknown' }
    const { allowedTools } = this.resolveChildTools(profile, record.delegationDepth)
    if (record.isolationMode !== 'worktree' && !hasMutatingSubagentTool(allowedTools)) {
      return { kind: 'read-only' }
    }
    const history = live ? undefined : await this.#runStore.loadWorkerHistory(runId)
    const owned = validateOwnedPaths(history?.ownedPaths ?? record.worktree?.ownedPaths, profile.id)
    if (!owned.ok) return { kind: 'unknown' }
    return { kind: 'delegate-writable', role: profile.id, ownedPaths: owned.paths }
  }

  async spawn(input: SpawnAgentRequest, context?: AgentCallContext): Promise<SubagentSpawnResult> {
    context?.signal?.throwIfAborted()
    if (this.#treeState.sessionAbortController.signal.aborted) {
      throw new ToolValidationError('Subagent coordinator is draining and cannot spawn new runs.')
    }
    if (
      !canDelegateAtDepth(
        this.#currentDepth,
        this.#effectiveMaxDepth,
        this.#options.callerCanDelegate
      )
    ) {
      throw new ToolValidationError(
        `Delegation depth limit reached (currentDepth=${this.#currentDepth}, maxAllowedDepth=${this.#effectiveMaxDepth}, hardCap=${MAX_DELEGATION_DEPTH}). Complete the remaining work directly instead of delegating further.`
      )
    }

    const specs: SpawnAgentSpec[] = input.agents
      ? [...input.agents]
      : [
          {
            role: input.role,
            title: input.title,
            task: input.task ?? '',
            premises: input.premises,
            contextMode: input.contextMode,
            isolationMode: input.isolationMode,
            sandboxMode: input.sandboxMode,
            approvalMode: input.approvalMode,
            mergePolicy: input.mergePolicy,
            outputFormat: input.outputFormat,
            ownedPaths: input.ownedPaths,
            verifyCommand: input.verifyCommand,
            maxSteps: input.maxSteps,
            timeoutMs: input.timeoutMs
          }
        ]

    if (specs.length === 0) {
      throw new ToolValidationError('SpawnAgent requires at least one agent specification.')
    }

    // Validate Premise-Guard up front across all specs before allocating resources.
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i]
      if (!spec.task.trim()) {
        throw new ToolValidationError(`Agent specification ${i + 1} requires a non-empty task.`)
      }
      const premiseRejection = validateSubagentPremises([spec.task], spec.premises)
      if (premiseRejection !== null) {
        throw new ToolValidationError(premiseRejection)
      }
    }

    const runInBackground =
      !this.#options.foregroundOnly && (input.background === true || input.runInBackground === true)
    const promoteAfterMs = this.#options.foregroundOnly
      ? undefined
      : (input.foregroundPromoteAfterMs ?? this.#options.foregroundPromoteAfterMs)

    this.#turnBudget.assertAvailable(specs.length, this.#treeState.semaphore)
    // Prepare every spec (resolving profiles, tools, fork context, writable preconditions,
    // and running outbound onBeforeDelegate hooks).
    const prepared: PreparedLaunchSpec[] = []
    for (let i = 0; i < specs.length; i += 1) {
      const item = await this.prepareLaunchSpec(
        i,
        specs[i],
        input.maxOutputTokens,
        context?.parentToolCallId,
        context?.signal
      )
      prepared.push(item)
    }

    // Build fork stagger plan (when >= 2 fork workers share a parent prefix digest).
    const staggerPlan = createForkStaggerPlan(
      prepared.map((item) => ({
        index: item.index,
        effectiveContextMode: item.effectiveContextMode,
        prefixDigest: item.forkPrefixDigest
      })),
      {
        forkStaggerMs: this.#options.forkStaggerMs,
        delay: this.#delay
      }
    )

    // Launch all workers concurrently (stagger followers wait on leader step 1 or delay).
    const finishLaunch = this.reserveLaunches(
      prepared.map((item) => item.runId),
      context?.signal
    )
    const launched = await Promise.all(
      prepared.map((item, idx) =>
        this.launchPreparedWorker(item, staggerPlan[idx], {
          runInBackground,
          promoteAfterMs,
          parentToolCallId: context?.parentToolCallId,
          parentSignal: context?.signal
        })
          .catch((error) => {
            this.#turnBudget.cancelReservation(item.runId, this.#treeState.semaphore)
            throw error
          })
          .finally(finishLaunch)
      )
    )

    if (runInBackground && !this.#treeState.sessionAbortController.signal.aborted) {
      return {
        runs: launched.map((entry): SubagentSpawnEntryResult => {
          const rec = entry.handle.getRecord()
          return {
            runId: rec.runId,
            workerId: rec.workerId,
            role: rec.role,
            state: rec.state,
            status: 'running_in_background',
            delegationDepth: rec.delegationDepth,
            effectiveContextMode: rec.effectiveContextMode,
            forkFallbackReason: rec.forkFallbackReason,
            worktree: rec.worktree
          }
        })
      }
    }

    // Foreground wait with foreground-to-background promotion support.
    const results = await Promise.all(launched.map((entry) => entry.awaitForegroundOrPromotion()))
    return { runs: results }
  }

  async send(input: SendAgentInput, context?: AgentCallContext): Promise<SubagentSendResult> {
    context?.signal?.throwIfAborted()
    const runId = input.runId.trim()
    const message = input.message.trim()
    if (!runId || !message) {
      throw new ToolValidationError('SendAgent requires non-empty runId and message.')
    }

    const liveHandle = this.#treeState.liveHandles.get(runId)
    if (liveHandle) {
      const steeringItem: SteeringMessageItem = {
        id: `steer_${randomUUID().slice(0, 12)}`,
        message,
        createdAt: this.#now()
      }
      await this.#runStore.enqueueSteering({
        id: steeringItem.id,
        runId,
        message: steeringItem.message,
        createdAt: steeringItem.createdAt
      })
      liveHandle.enqueueSteering(steeringItem)

      const record = liveHandle.getRecord()
      this.appendAndEmitEvent({
        id: `evt_${randomUUID().slice(0, 12)}`,
        runId,
        sessionId: this.#options.sessionId,
        workerId: liveHandle.workerId,
        role: liveHandle.role,
        kind: 'message_sent',
        state: record.state,
        message,
        timestamp: this.#now()
      })

      if (input.wait === true) {
        const outcome = await this.awaitHandleWithTimeout(
          liveHandle,
          input.timeoutMs,
          context?.signal
        )
        if (outcome) {
          return this.outcomeToSendResult(outcome, 'steered')
        }
      }
      return {
        runId,
        workerId: liveHandle.workerId,
        role: liveHandle.role,
        delivery: 'steered',
        state: liveHandle.getRecord().state
      }
    }

    // Durable full-history resume for any settled run.
    if (this.#treeState.sessionAbortController.signal.aborted) {
      throw new ToolValidationError('Subagent coordinator is draining and cannot resume runs.')
    }
    const existingRun = await this.#runStore.getRun(runId)
    if (!existingRun) {
      throw new ToolValidationError(`Unknown subagent runId "${runId}".`)
    }
    if (!isSettledSubagentState(existingRun.state)) {
      throw new ToolValidationError(
        `Subagent "${runId}" is currently in active state "${existingRun.state}" and cannot be resumed concurrently.`
      )
    }

    this.#turnBudget.assertAvailable(1, this.#treeState.semaphore)
    const historySnapshot = await this.#runStore.loadWorkerHistory(runId)
    if (!historySnapshot) {
      throw new ToolValidationError(
        `Persisted history for subagent "${runId}" is unavailable; spawn a new agent instead.`
      )
    }

    const premiseRejection = validateSubagentPremises([message])
    if (premiseRejection !== null) {
      throw new ToolValidationError(premiseRejection)
    }

    const profile = findProfile(this.#profiles, existingRun.role)
    if (!profile) {
      throw new ToolValidationError(
        `Unknown subagent role "${existingRun.role}" for run "${runId}".`
      )
    }

    const { allowedTools, childCanDelegate } = this.resolveChildTools(
      profile,
      existingRun.delegationDepth
    )
    if (allowedTools.length === 0) {
      throw new ToolValidationError(
        `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
      )
    }

    const isWritable = hasMutatingSubagentTool(allowedTools)
    let ownedPaths = historySnapshot.ownedPaths ?? existingRun.worktree?.ownedPaths
    if (isWritable) {
      const ownedCheck = validateOwnedPaths(ownedPaths, profile.id)
      if (!ownedCheck.ok) {
        throw new ToolValidationError(ownedCheck.message)
      }
      ownedPaths = ownedCheck.paths
      if (!this.#options.worktreePool) {
        throw new ToolValidationError(
          `Writable subagent role "${profile.id}" requires isolated worktree execution.`
        )
      }
    }

    const effectiveApprovalMode = attenuateApprovalMode(
      attenuateApprovalMode(this.#parentApprovalMode, profile.approvalMode),
      existingRun.approvalMode
    )
    const effectiveSandboxMode = attenuateSandboxMode(
      attenuateSandboxMode(this.#parentSandboxMode, profile.sandboxMode),
      existingRun.sandboxMode
    )

    let effectivePrompt = message
    if (this.#options.onBeforeDelegate) {
      const beforeResult = await this.runBeforeDelegateHook({
        runId,
        workerId: existingRun.workerId,
        profile,
        parentToolCallId: context?.parentToolCallId,
        task: message,
        isResume: true,
        delegationDepth: existingRun.delegationDepth,
        allowedTools,
        approvalMode: effectiveApprovalMode,
        sandboxMode: effectiveSandboxMode,
        isWritable,
        ownedPaths,
        verifyCommand: historySnapshot.verifyCommand,
        signal: context?.signal ?? this.#treeState.sessionAbortController.signal
      })
      effectivePrompt = beforeResult.task
      if (beforeResult.ownedPaths !== undefined) {
        ownedPaths = beforeResult.ownedPaths
      }
    }

    const resolvedProvider = this.#options.resolveProvider?.(profile)
    const workerProvider = resolvedProvider?.provider ?? this.#options.provider
    const workerModelKey = resolvedProvider?.modelKey ?? profile.modelKey ?? existingRun.modelKey
    const workerThinkingEffort: ThinkingSelection =
      resolvedProvider?.thinkingEffort ?? profile.thinkingEffort ?? 'none'

    const forkPrefix = structuredClone([...historySnapshot.forkPrefix])
    const forkPrefixTokens =
      forkPrefix.length > 0
        ? estimatePreparedContextTokens(forkPrefix, historySnapshot.forkTools).estimatedInputTokens
        : 0

    const resumedMessages: ChatProviderMessage[] = [
      ...structuredClone([...historySnapshot.messages]),
      { role: 'user', parts: [{ type: 'text', text: effectivePrompt }] }
    ]

    const budget: SubagentBudgetConfig = {
      maxSteps: workerLimit(
        this.#options.turnLimits?.maxSteps,
        profile.maxSteps,
        existingRun.budget.maxSteps
      ),
      maxToolCalls: existingRun.budget.maxToolCalls,
      maxInputTokens: existingRun.budget.maxInputTokens,
      maxOutputTokens: this.#options.defaultMaxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      timeoutMs: workerLimit(
        this.#options.turnLimits?.timeoutMs,
        Math.min(profile.timeoutMs, existingRun.budget.timeoutMs),
        input.timeoutMs ?? existingRun.budget.timeoutMs
      ),
      stepStallTimeoutMs: this.#options.stepStallTimeoutMs
    }

    const mergeMode: SubagentMergeMode =
      existingRun.worktree?.mergePolicy ?? profile.mergePolicy ?? 'auto'
    const outputFormat: SubagentOutputFormat = 'markdown'

    const noopStagger: ForkStaggerSlot = {
      index: 0,
      isStaggerLeader: false,
      isStaggerFollower: false,
      waitBeforeStart: async (signal) => {
        signal?.throwIfAborted()
      },
      markFirstStepSettled: () => {}
    }

    const runInBackground = !this.#options.foregroundOnly && input.wait === false
    const finishLaunch = this.reserveLaunches([runId], context?.signal)
    const launched = await this.executeWorkerRun({
      runId,
      workerId: existingRun.workerId,
      profile,
      task: existingRun.task,
      promptText: effectivePrompt,
      delegationDepth: existingRun.delegationDepth,
      resumed: true,
      allowedTools,
      childCanDelegate,
      isWritable,
      ownedPaths,
      mergeMode,
      verifyCommand: historySnapshot.verifyCommand,
      outputFormat,
      effectiveContextMode: historySnapshot.effectiveContextMode,
      forkFallbackReason: existingRun.forkFallbackReason,
      forkPrefix,
      forkPrefixTokens,
      forkTools: historySnapshot.forkTools,
      forkSessionId: historySnapshot.forkSessionId,
      forkInputBudgetTokens: historySnapshot.forkInputBudgetTokens,
      effectiveApprovalMode,
      effectiveSandboxMode,
      budget,
      workerProvider,
      workerModelKey,
      workerThinkingEffort,
      initialMessages: resumedMessages,
      priorUsage: existingRun.usage,
      priorStepsUsed: existingRun.budget.stepsUsed,
      existingRecord: existingRun,
      staggerSlot: noopStagger,
      runInBackground,
      parentToolCallId: context?.parentToolCallId,
      parentSignal: context?.signal
    })
      .catch((error) => {
        this.#turnBudget.cancelReservation(runId, this.#treeState.semaphore)
        throw error
      })
      .finally(finishLaunch)

    if (runInBackground && !this.#treeState.sessionAbortController.signal.aborted) {
      return {
        runId,
        workerId: existingRun.workerId,
        role: existingRun.role,
        delivery: 'resumed',
        state: launched.handle.getRecord().state
      }
    }

    const outcome = await this.awaitHandleWithTimeout(
      launched.handle,
      this.#options.foregroundOnly ? undefined : input.timeoutMs,
      context?.signal
    )
    if (outcome) {
      return this.outcomeToSendResult(outcome, 'resumed')
    }
    return {
      runId,
      workerId: existingRun.workerId,
      role: existingRun.role,
      delivery: 'resumed',
      state: launched.handle.getRecord().state
    }
  }

  async wait(input: WaitAgentsInput, context?: AgentCallContext): Promise<SubagentWaitResult> {
    context?.signal?.throwIfAborted()
    const uniqueIds = [...new Set(input.runIds.map((id) => id.trim()).filter(Boolean))]
    if (uniqueIds.length === 0) {
      throw new ToolValidationError('WaitAgents requires at least one non-empty runId.')
    }
    const mode = input.mode ?? 'all'

    const collectSnapshot = async (): Promise<{
      readonly completed: SubagentRunRecord[]
      readonly pending: SubagentRunRecord[]
    }> => {
      const completed: SubagentRunRecord[] = []
      const pending: SubagentRunRecord[] = []
      for (const id of uniqueIds) {
        const live = this.#treeState.liveHandles.get(id)
        const stored = await this.#runStore.getRun(id)
        const record = stored ?? live?.getRecord()
        if (!record) {
          throw new ToolValidationError(`Unknown subagent runId "${id}".`)
        }
        if (live && !isSettledSubagentState(record.state)) {
          pending.push(record)
        } else if (isSettledSubagentState(record.state)) {
          completed.push(record)
        } else {
          pending.push(record)
        }
      }
      return { completed, pending }
    }

    const initial = await collectSnapshot()
    if (initial.pending.length === 0 || (mode === 'any' && initial.completed.length > 0)) {
      return { completed: initial.completed, pending: initial.pending, timedOut: false }
    }

    const activePromises = initial.pending
      .map((rec) => this.#treeState.liveHandles.get(rec.runId)?.promise)
      .filter((promise): promise is Promise<SubagentRunOutcome> => promise !== undefined)

    if (activePromises.length === 0) {
      return { completed: initial.completed, pending: initial.pending, timedOut: false }
    }

    const waitTarget =
      mode === 'any'
        ? Promise.race(activePromises).then(() => 'settled' as const)
        : Promise.allSettled(activePromises).then(() => 'settled' as const)

    let timedOut: boolean
    const raceController = new AbortController()
    const onAbort = (): void => {
      raceController.abort(context?.signal?.reason ?? new Error('WaitAgents aborted.'))
    }
    context?.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const racers: Array<Promise<'settled' | 'timeout' | 'aborted'>> = [waitTarget]
      if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
        racers.push(
          this.#delay(input.timeoutMs, raceController.signal)
            .then(() => 'timeout' as const)
            .catch(() => 'aborted' as const)
        )
      }
      if (context?.signal) {
        racers.push(
          new Promise<'aborted'>((resolveAbort) => {
            if (context.signal?.aborted) {
              resolveAbort('aborted')
              return
            }
            context.signal?.addEventListener('abort', () => resolveAbort('aborted'), { once: true })
          })
        )
      }

      const winner = await Promise.race(racers)
      if (context?.signal?.aborted) {
        context.signal.throwIfAborted()
      }
      timedOut = winner === 'timeout'
    } finally {
      context?.signal?.removeEventListener('abort', onAbort)
      if (!raceController.signal.aborted) {
        raceController.abort(new Error('WaitAgents finished'))
      }
    }

    const finalSnapshot = await collectSnapshot()
    return {
      completed: finalSnapshot.completed,
      pending: finalSnapshot.pending,
      timedOut
    }
  }

  async stop(input: StopAgentRequest, context?: AgentCallContext): Promise<SubagentStopResult> {
    context?.signal?.throwIfAborted()
    const runId = input.runId.trim()
    const mode = input.mode ?? 'abort'
    const reason = input.reason?.trim()

    const live = this.#treeState.liveHandles.get(runId)
    if (live) {
      if (mode === 'wrap_up') {
        live.requestWrapUp(reason)
        const outcome = await live.promise
        let worktreeDiscarded: boolean | undefined
        if (input.discardWorktree === true && this.#options.worktreePool) {
          const discarded = await this.discardWorktree(runId, reason)
          worktreeDiscarded = discarded.discarded
        }
        return {
          runId,
          workerId: live.workerId,
          mode: 'wrap_up',
          state: worktreeDiscarded ? 'discarded' : outcome.state,
          summary: outcome.summary,
          worktreeDiscarded
        }
      }

      live.abortController.abort(new Error(reason ?? `Subagent "${runId}" stopped by StopAgent.`))
      const outcome = await live.promise
      let worktreeDiscarded: boolean | undefined
      if (input.discardWorktree === true && this.#options.worktreePool) {
        const discarded = await this.discardWorktree(runId, reason)
        worktreeDiscarded = discarded.discarded
      }
      return {
        runId,
        workerId: live.workerId,
        mode: 'abort',
        state: worktreeDiscarded ? 'discarded' : outcome.state,
        summary: outcome.summary,
        worktreeDiscarded
      }
    }

    const stored = await this.#runStore.getRun(runId)
    if (!stored) {
      throw new ToolValidationError(`Unknown subagent runId "${runId}".`)
    }
    let worktreeDiscarded: boolean | undefined
    let finalState = stored.state
    if (input.discardWorktree === true && this.#options.worktreePool) {
      const discarded = await this.discardWorktree(runId, reason)
      worktreeDiscarded = discarded.discarded
      finalState = discarded.run.state
    }
    return {
      runId,
      workerId: stored.workerId,
      mode,
      state: finalState,
      summary: stored.summary,
      worktreeDiscarded
    }
  }

  async list(filter?: ListSubagentRunsFilter): Promise<readonly SubagentRunRecord[]> {
    const effectiveFilter: ListSubagentRunsFilter = {
      sessionId: filter?.sessionId ?? this.#options.sessionId,
      parentRunId: filter?.parentRunId,
      states: filter?.states
    }
    return this.#runStore.listRuns(effectiveFilter)
  }

  promoteToBackground(runId: string): boolean {
    const live = this.#treeState.liveHandles.get(runId.trim())
    if (!live) return false
    return live.promoteToBackground()
  }

  async inspectWorktreeDiff(
    runId: string,
    options?: InspectWorktreeDiffRequest
  ): Promise<SubagentWorktreeDiffResult> {
    if (!this.#options.worktreePool) {
      throw new ToolValidationError('Worktree pool is not configured on this coordinator.')
    }
    const run = await this.#runStore.getRun(runId.trim())
    if (!run) {
      throw new ToolValidationError(`Unknown subagent runId "${runId}".`)
    }
    const lease = this.#options.worktreePool.get(run.workerId)
    if (!lease) {
      throw new ToolValidationError(
        `No active or retained worktree found for subagent "${runId}" (${run.workerId}).`
      )
    }
    const diff = await inspectWorktreeDiff(lease, options)
    return {
      runId: run.runId,
      workerId: run.workerId,
      files: diff.files,
      diffStat: diff.diffStat,
      diffText: diff.diffText
    }
  }

  async mergeWorktree(runId: string, options?: MergeWorktreeRequest): Promise<MergeWorktreeResult> {
    if (!this.#options.worktreePool) {
      throw new ToolValidationError('Worktree pool is not configured on this coordinator.')
    }
    const run = await this.#runStore.getRun(runId.trim())
    if (!run) {
      throw new ToolValidationError(`Unknown subagent runId "${runId}".`)
    }
    const lease = this.#options.worktreePool.get(run.workerId)
    if (!lease) {
      throw new ToolValidationError(
        `No retained worktree found for subagent "${runId}" (${run.workerId}).`
      )
    }

    const history = await this.#runStore.loadWorkerHistory(run.runId)
    const ownedPaths = run.worktree?.ownedPaths ?? lease.ownedPaths ?? history?.ownedPaths
    const verifyCommand = options?.verifyCommand ?? history?.verifyCommand

    // Enforce Tier-1 manifest authorization hook if modified files include Tier-1 manifests.
    if (this.#options.authorizeTier1Manifests) {
      const diff = await inspectWorktreeDiff(lease)
      const tier1Paths = diff.files
        .map((file) => file.path)
        .filter((relPath) => getPathProtectionTier(relPath) === 1)
      if (tier1Paths.length > 0) {
        const decision = await this.#options.authorizeTier1Manifests({
          runId: run.runId,
          workerId: run.workerId,
          role: run.role,
          tier1Paths,
          ownedPaths: ownedPaths ?? [],
          signal: this.#treeState.sessionAbortController.signal
        })
        if (!decision.allowed) {
          const reason =
            decision.reason ??
            `Tier-1 manifest merge authorization denied for: ${tier1Paths.join(', ')}.`
          const updatedWorktree: SubagentWorktreeInfo = {
            ...(run.worktree ?? { state: 'ready_for_merge', mergePolicy: 'manual' }),
            state: 'ready_for_merge'
          }
          const updatedRun =
            (await this.#runStore.updateWorktreeState(run.runId, {
              state: 'waiting_merge',
              worktree: updatedWorktree,
              error: reason,
              updatedAt: this.#now()
            })) ?? run
          emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: updatedRun })
          return {
            runId: run.runId,
            workerId: run.workerId,
            committed: false,
            rolledBack: false,
            stage: 'extract_security_gate',
            reason,
            appliedFiles: [],
            run: updatedRun
          }
        }
      }
    }

    const patchResult = await this.#options.worktreePool.merge(run.workerId, {
      ownedPaths,
      verifyCommand,
      requiredChecks: options?.requiredChecks,
      verifyTimeoutMs: this.#options.patchTransaction?.verifyTimeoutMs,
      verifySandboxMode: this.#options.patchTransaction?.verifySandboxMode,
      verifySandboxFailClosed: this.#options.patchTransaction?.verifySandboxFailClosed,
      verifyDenyNetwork: this.#options.patchTransaction?.verifyDenyNetwork,
      gitExecutable: this.#options.patchTransaction?.gitExecutable,
      runVerifyCommand: this.#options.patchTransaction?.runVerifyCommand,
      scenarioId: `subagent-merge:${run.role}:${run.workerId}`,
      cleanupOnCommit: true,
      releaseLeases: () => {
        this.#treeState.fileLeases.release(run.workerId)
      }
    })

    const ts = this.#now()
    if (patchResult.committed) {
      const mergedWorktree: SubagentWorktreeInfo = {
        ...(run.worktree ?? { state: 'merged', mergePolicy: 'manual' }),
        state: 'merged'
      }
      const updatedRun = (await this.#runStore.updateWorktreeState(run.runId, {
        state: 'merged',
        worktree: mergedWorktree,
        finishedAt: ts,
        updatedAt: ts
      })) ?? { ...run, state: 'merged', worktree: mergedWorktree, updatedAt: ts }

      emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: updatedRun })
      this.appendAndEmitEvent({
        id: `evt_${randomUUID().slice(0, 12)}`,
        runId: run.runId,
        sessionId: this.#options.sessionId,
        workerId: run.workerId,
        role: run.role,
        kind: 'worktree_updated',
        state: 'merged',
        message: `Manually merged ${patchResult.appliedFiles.length} file(s) into main workspace.`,
        timestamp: ts
      })

      return {
        runId: run.runId,
        workerId: run.workerId,
        committed: true,
        rolledBack: false,
        stage: patchResult.stage,
        appliedFiles: [...patchResult.appliedFiles],
        run: updatedRun
      }
    }

    const conflictWorktree: SubagentWorktreeInfo = {
      ...(run.worktree ?? { state: 'conflict', mergePolicy: 'manual' }),
      state: patchResult.stage === 'base_currency_check' ? 'conflict' : 'ready_for_merge',
      conflictFiles: patchResult.conflicts ? [...patchResult.conflicts] : undefined
    }
    const updatedRun = (await this.#runStore.updateWorktreeState(run.runId, {
      state: 'waiting_merge',
      worktree: conflictWorktree,
      error: patchResult.reason,
      updatedAt: ts
    })) ?? { ...run, worktree: conflictWorktree, error: patchResult.reason, updatedAt: ts }

    emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: updatedRun })
    this.appendAndEmitEvent({
      id: `evt_${randomUUID().slice(0, 12)}`,
      runId: run.runId,
      sessionId: this.#options.sessionId,
      workerId: run.workerId,
      role: run.role,
      kind: 'worktree_updated',
      state: 'waiting_merge',
      message: patchResult.reason,
      timestamp: ts
    })

    return {
      runId: run.runId,
      workerId: run.workerId,
      committed: false,
      rolledBack: patchResult.rolledBack,
      stage: patchResult.stage,
      reason: patchResult.reason,
      appliedFiles: [],
      conflicts: patchResult.conflicts ? [...patchResult.conflicts] : undefined,
      run: updatedRun
    }
  }

  async discardWorktree(runId: string, reason?: string): Promise<DiscardWorktreeResult> {
    const run = await this.#runStore.getRun(runId.trim())
    if (!run) {
      throw new ToolValidationError(`Unknown subagent runId "${runId}".`)
    }
    this.#treeState.fileLeases.release(run.workerId)
    const discarded = this.#options.worktreePool
      ? await this.#options.worktreePool.discard(run.workerId)
      : false

    const ts = this.#now()
    const discardedWorktree: SubagentWorktreeInfo = {
      ...(run.worktree ?? { state: 'discarded', mergePolicy: 'manual' }),
      state: 'discarded'
    }
    const updatedRun = (await this.#runStore.updateWorktreeState(run.runId, {
      state: 'discarded',
      worktree: discardedWorktree,
      summary: reason ? `Worktree discarded: ${reason}` : 'Worktree discarded.',
      finishedAt: ts,
      updatedAt: ts
    })) ?? { ...run, state: 'discarded', worktree: discardedWorktree, updatedAt: ts }

    emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: updatedRun })
    this.appendAndEmitEvent({
      id: `evt_${randomUUID().slice(0, 12)}`,
      runId: run.runId,
      sessionId: this.#options.sessionId,
      workerId: run.workerId,
      role: run.role,
      kind: 'worktree_updated',
      state: 'discarded',
      message: reason ? `Worktree discarded: ${reason}` : 'Worktree discarded.',
      timestamp: ts
    })

    return {
      runId: run.runId,
      workerId: run.workerId,
      discarded,
      run: updatedRun
    }
  }

  async drain(reason?: string): Promise<void> {
    const abortError = new Error(reason ?? 'Subagent coordinator drained on host shutdown.')
    if (!this.#treeState.sessionAbortController.signal.aborted) {
      this.#treeState.sessionAbortController.abort(abortError)
    }
    const pending = pendingLaunches.get(this.#treeState)
    if (pending?.size) await Promise.all(pending)
    const handles = [...this.#treeState.liveHandles.values()]
    for (const handle of handles) {
      if (!handle.abortController.signal.aborted) {
        handle.abortController.abort(abortError)
      }
    }
    await Promise.allSettled(handles.map((handle) => handle.promise))
  }

  private resolveChildTools(profile: SubagentProfile, childDepth: number): ResolvedChildTools {
    const childCanDelegate =
      profile.canDelegate !== undefined &&
      profile.canDelegate !== false &&
      canDelegateAtDepth(childDepth, this.#effectiveMaxDepth, profile.canDelegate)

    const parentToolNames = new Set(this.#options.parentRegistry.definitions.map((def) => def.name))
    // Depth permits delegation, but never adds controls absent from the role or its parent.
    const controls = this.#options.parentOrchestrationTools ?? ORCHESTRATION_TOOL_NAMES
    for (const name of ORCHESTRATION_TOOL_NAMES) {
      if (childCanDelegate && controls.includes(name)) parentToolNames.add(name)
      else parentToolNames.delete(name)
    }

    const normalizedProfileTools = Array.from(
      new Set(
        profile.allowedTools.map((toolName) =>
          toolName === 'RunToolProgram' ? 'RunCode' : toolName
        )
      )
    )
    return {
      allowedTools: intersectAllowedTools([...parentToolNames], normalizedProfileTools),
      childCanDelegate
    }
  }

  private resolveForkContext(
    requestedMode: SubagentContextMode,
    workerModelKey: string | undefined
  ): ForkContextResolution {
    if (requestedMode !== 'fork') return {}
    if (this.#options.allowFork === false) return { fallbackReason: 'fork_disabled' }
    if (
      this.#options.parentModelKey !== undefined &&
      workerModelKey !== undefined &&
      workerModelKey !== this.#options.parentModelKey
    ) {
      return { fallbackReason: 'heterogeneous_model' }
    }
    const candidate = this.#options.getForkContext?.()
    if (!candidate) return { fallbackReason: 'missing_context' }
    if (candidate.idleTtlExpired) return { fallbackReason: 'cold_cache' }
    if (
      candidate.messages.length === 0 ||
      buildSettledForkPrefix(candidate.messages).length === 0
    ) {
      return { fallbackReason: 'missing_context' }
    }
    return { forkContext: candidate }
  }

  private async prepareLaunchSpec(
    index: number,
    spec: SpawnAgentSpec,
    maxOutputTokensOverride: number | undefined,
    parentToolCallId: string | undefined,
    parentSignal: AbortSignal | undefined
  ): Promise<PreparedLaunchSpec> {
    const {
      profile,
      childDepth,
      allowedTools,
      childCanDelegate,
      isWritable,
      ownedPaths: scope
    } = this.resolveLaunchScope(spec)
    let ownedPaths = scope

    const effectiveApprovalMode = attenuateApprovalMode(
      attenuateApprovalMode(this.#parentApprovalMode, profile.approvalMode),
      spec.approvalMode
    )
    const roleSandbox = attenuateSandboxMode(this.#parentSandboxMode, profile.sandboxMode)
    const effectiveSandboxMode = attenuateSandboxMode(
      isWritable ? roleSandbox : 'read-only',
      spec.sandboxMode
    )

    const runId = this.#createRunId(profile.id)
    const workerId = this.#createWorkerId(profile.id)

    let effectiveTask = spec.task.trim()
    if (this.#options.onBeforeDelegate) {
      const beforeResult = await this.runBeforeDelegateHook({
        runId,
        workerId,
        profile,
        parentToolCallId,
        task: effectiveTask,
        isResume: false,
        delegationDepth: childDepth,
        allowedTools,
        approvalMode: effectiveApprovalMode,
        sandboxMode: effectiveSandboxMode,
        isWritable,
        ownedPaths,
        verifyCommand: spec.verifyCommand,
        signal: parentSignal ?? this.#treeState.sessionAbortController.signal
      })
      effectiveTask = beforeResult.task
      if (beforeResult.ownedPaths !== undefined) {
        ownedPaths = beforeResult.ownedPaths
      }
    }

    const promptText =
      spec.premises && spec.premises.length > 0
        ? `${formatStructuredPremises(spec.premises)}\n\n${effectiveTask}`
        : effectiveTask

    const outputFormat: SubagentOutputFormat = spec.outputFormat ?? 'markdown'
    const requiredMemoryPremises = extractRequiredMemoryPremises(effectiveTask, spec.premises)
    const requirePremiseVerdicts = requiredMemoryPremises.length > 0

    const resolvedProvider = this.#options.resolveProvider?.(profile)
    const workerProvider = resolvedProvider?.provider ?? this.#options.provider
    const workerModelKey =
      resolvedProvider?.modelKey ?? profile.modelKey ?? this.#options.parentModelKey
    const workerThinkingEffort: ThinkingSelection =
      resolvedProvider?.thinkingEffort ?? profile.thinkingEffort ?? 'none'

    const requestedContextMode: SubagentContextMode = spec.contextMode ?? profile.contextMode
    const forkResolution = this.resolveForkContext(requestedContextMode, workerModelKey)
    let effectiveContextMode: SubagentContextMode = 'isolated'
    let forkPrefix: ChatProviderMessage[] = []
    let forkPrefixTokens = 0
    let forkPrefixDigest: string | undefined
    let forkTools: readonly ChatProviderTool[] | undefined
    let forkSessionId: string | undefined
    let forkInputBudgetTokens: number | undefined

    if (forkResolution.forkContext) {
      effectiveContextMode = 'fork'
      forkPrefix = buildSettledForkPrefix(forkResolution.forkContext.messages)
      forkTools = forkResolution.forkContext.tools
      forkSessionId = forkResolution.forkContext.sessionId
      forkInputBudgetTokens = forkResolution.forkContext.inputBudgetTokens
      forkPrefixTokens = estimatePreparedContextTokens(forkPrefix, forkTools).estimatedInputTokens
      forkPrefixDigest =
        forkResolution.forkContext.prefixDigest ?? computeForkPrefixDigest(forkPrefix)
    }

    const maxSteps = workerLimit(
      this.#options.turnLimits?.maxSteps,
      profile.maxSteps,
      spec.maxSteps ?? profile.maxSteps
    )
    let initialMessages: ChatProviderMessage[]
    if (effectiveContextMode === 'fork') {
      initialMessages = [
        {
          role: 'user',
          parts: [
            {
              type: 'text',
              text: `${buildForkTaskPrefix(profile, allowedTools, outputFormat, requirePremiseVerdicts)}${promptText}`
            }
          ]
        }
      ]
    } else {
      initialMessages = [
        {
          role: 'system',
          parts: [
            {
              type: 'text',
              text: buildIsolatedSystemPrompt(
                profile,
                outputFormat,
                requirePremiseVerdicts,
                maxSteps
              )
            }
          ]
        }
      ]
      if (this.#options.projectInstructions) {
        initialMessages.push({
          role: 'user',
          parts: [{ type: 'text', text: this.#options.projectInstructions }]
        })
      }
      initialMessages.push({
        role: 'user',
        parts: [{ type: 'text', text: promptText }]
      })
    }

    const budget: SubagentBudgetConfig = {
      maxSteps,
      maxToolCalls: profile.maxToolCalls,
      maxInputTokens: profile.maxInputTokens,
      maxOutputTokens:
        maxOutputTokensOverride ??
        this.#options.defaultMaxOutputTokens ??
        DEFAULT_MAX_OUTPUT_TOKENS,
      timeoutMs: workerLimit(
        this.#options.turnLimits?.timeoutMs,
        profile.timeoutMs,
        spec.timeoutMs ?? profile.timeoutMs
      ),
      stepStallTimeoutMs: this.#options.stepStallTimeoutMs
    }

    const mergeMode: SubagentMergeMode = spec.mergePolicy ?? profile.mergePolicy ?? 'auto'

    return {
      index,
      runId,
      workerId,
      profile,
      spec,
      promptText,
      effectiveTaskText: effectiveTask,
      allowedTools,
      childCanDelegate,
      isWritable,
      ownedPaths,
      mergeMode,
      verifyCommand: spec.verifyCommand,
      outputFormat,
      effectiveContextMode,
      forkFallbackReason: forkResolution.fallbackReason,
      forkPrefix,
      forkPrefixTokens,
      forkPrefixDigest,
      forkTools,
      forkSessionId,
      forkInputBudgetTokens,
      effectiveApprovalMode,
      effectiveSandboxMode,
      budget,
      workerProvider,
      workerModelKey,
      workerThinkingEffort,
      initialMessages
    }
  }

  private async launchPreparedWorker(
    item: PreparedLaunchSpec,
    staggerSlot: ForkStaggerSlot,
    launchOptions: {
      readonly runInBackground: boolean
      readonly promoteAfterMs?: number
      readonly parentToolCallId?: string
      readonly parentSignal?: AbortSignal
    }
  ) {
    const createdAt = this.#now()
    const initialWorktree: SubagentWorktreeInfo | undefined = item.isWritable
      ? {
          state: 'none',
          ownedPaths: item.ownedPaths ? [...item.ownedPaths] : undefined,
          mergePolicy: item.mergeMode
        }
      : undefined

    const initialRecord: SubagentRunRecord = {
      runId: item.runId,
      sessionId: this.#options.sessionId,
      parentRunId: this.#options.parentRunId ?? this.#options.getParentRunId?.(),
      parentToolCallId: launchOptions.parentToolCallId,
      workerId: item.workerId,
      role: item.profile.id,
      title: item.spec.title,
      task: item.effectiveTaskText,
      premises: item.spec.premises ? [...item.spec.premises] : undefined,
      state: 'queued',
      contextMode: item.spec.contextMode ?? item.profile.contextMode,
      effectiveContextMode: item.effectiveContextMode,
      forkFallbackReason: item.forkFallbackReason,
      isolationMode: item.isWritable ? 'worktree' : 'shared-readonly',
      sandboxMode: item.effectiveSandboxMode,
      approvalMode: item.effectiveApprovalMode,
      delegationDepth: this.#currentDepth + 1,
      modelKey: item.workerModelKey,
      budget: {
        stepsUsed: 0,
        maxSteps: item.budget.maxSteps,
        toolCallsUsed: 0,
        maxToolCalls: item.budget.maxToolCalls,
        inputTokensUsed: 0,
        maxInputTokens: item.budget.maxInputTokens,
        elapsedMs: 0,
        timeoutMs: item.budget.timeoutMs
      },
      usage: emptySubagentUsage(),
      worktree: initialWorktree,
      createdAt,
      updatedAt: createdAt
    }

    const initialHistorySnapshot: SubagentWorkerHistorySnapshot = {
      runId: item.runId,
      workerId: item.workerId,
      role: item.profile.id,
      effectiveContextMode: item.effectiveContextMode,
      forkPrefix: structuredClone([...item.forkPrefix]),
      forkTools: item.forkTools,
      forkSessionId: item.forkSessionId,
      forkInputBudgetTokens: item.forkInputBudgetTokens,
      ownedPaths: item.ownedPaths ? [...item.ownedPaths] : undefined,
      verifyCommand: item.verifyCommand,
      messages: structuredClone([...item.initialMessages]),
      updatedAt: createdAt
    }

    await this.#runStore.createRun(initialRecord, initialHistorySnapshot)
    emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: initialRecord })
    this.appendAndEmitEvent({
      id: `evt_${randomUUID().slice(0, 12)}`,
      runId: item.runId,
      sessionId: this.#options.sessionId,
      workerId: item.workerId,
      role: item.profile.id,
      kind: 'spawned',
      state: 'queued',
      message: `Spawned subagent [${item.profile.id}] (${item.workerId}).`,
      timestamp: createdAt
    })

    return this.executeWorkerRun({
      runId: item.runId,
      workerId: item.workerId,
      profile: item.profile,
      task: item.effectiveTaskText,
      promptText: item.promptText,
      premises: item.spec.premises,
      delegationDepth: this.#currentDepth + 1,
      resumed: false,
      allowedTools: item.allowedTools,
      childCanDelegate: item.childCanDelegate,
      isWritable: item.isWritable,
      ownedPaths: item.ownedPaths,
      mergeMode: item.mergeMode,
      verifyCommand: item.verifyCommand,
      outputFormat: item.outputFormat,
      effectiveContextMode: item.effectiveContextMode,
      forkFallbackReason: item.forkFallbackReason,
      forkPrefix: item.forkPrefix,
      forkPrefixTokens: item.forkPrefixTokens,
      forkTools: item.forkTools,
      forkSessionId: item.forkSessionId,
      forkInputBudgetTokens: item.forkInputBudgetTokens,
      effectiveApprovalMode: item.effectiveApprovalMode,
      effectiveSandboxMode: item.effectiveSandboxMode,
      budget: item.budget,
      workerProvider: item.workerProvider,
      workerModelKey: item.workerModelKey,
      workerThinkingEffort: item.workerThinkingEffort,
      initialMessages: item.initialMessages,
      existingRecord: initialRecord,
      staggerSlot,
      runInBackground: launchOptions.runInBackground,
      promoteAfterMs: launchOptions.promoteAfterMs,
      parentToolCallId: launchOptions.parentToolCallId,
      parentSignal: launchOptions.parentSignal
    })
  }

  private async executeWorkerRun(params: {
    readonly runId: string
    readonly workerId: string
    readonly profile: SubagentProfile
    readonly task: string
    readonly promptText: string
    readonly premises?: readonly SubagentPremise[]
    readonly delegationDepth: number
    readonly resumed: boolean
    readonly allowedTools: readonly string[]
    readonly childCanDelegate: boolean
    readonly isWritable: boolean
    readonly ownedPaths?: readonly string[]
    readonly mergeMode: SubagentMergeMode
    readonly verifyCommand?: string
    readonly outputFormat: SubagentOutputFormat
    readonly effectiveContextMode: SubagentContextMode
    readonly forkFallbackReason?: SubagentForkFallbackReason
    readonly forkPrefix: readonly ChatProviderMessage[]
    readonly forkPrefixTokens: number
    readonly forkTools?: readonly ChatProviderTool[]
    readonly forkSessionId?: string
    readonly forkInputBudgetTokens?: number
    readonly effectiveApprovalMode: ApprovalMode
    readonly effectiveSandboxMode: SandboxMode
    readonly budget: SubagentBudgetConfig
    readonly workerProvider: SubagentCoordinatorOptions['provider']
    readonly workerModelKey?: string
    readonly workerThinkingEffort: ThinkingSelection
    readonly initialMessages: readonly ChatProviderMessage[]
    readonly priorUsage?: SubagentRunRecord['usage']
    readonly priorStepsUsed?: number
    readonly existingRecord: SubagentRunRecord
    readonly staggerSlot: ForkStaggerSlot
    readonly runInBackground: boolean
    readonly promoteAfterMs?: number
    readonly parentToolCallId?: string
    readonly parentSignal?: AbortSignal
  }) {
    const workerAbortController = new AbortController()
    const timeoutController = new AbortController()
    const steeringQueue: SteeringMessageItem[] = []
    let latestRecord: SubagentRunRecord = structuredClone(params.existingRecord)

    // Session-level drain ALWAYS cancels every worker (both foreground and background).
    const onSessionAbort = (): void => {
      if (!workerAbortController.signal.aborted) {
        workerAbortController.abort(
          this.#treeState.sessionAbortController.signal.reason ??
            new Error('Subagent aborted by host drain.')
        )
      }
    }
    if (this.#treeState.sessionAbortController.signal.aborted) {
      onSessionAbort()
    } else {
      this.#treeState.sessionAbortController.signal.addEventListener('abort', onSessionAbort, {
        once: true
      })
    }

    // Foreground workers initially cancel on parent tool call abort; promoting to background
    // detaches this listener so the worker keeps running on its session-scoped AbortController!
    let isBackground = params.runInBackground
    const onParentAbort = (): void => {
      if (!isBackground && !workerAbortController.signal.aborted) {
        workerAbortController.abort(
          params.parentSignal?.reason ?? new Error('Parent turn aborted foreground subagent.')
        )
      }
    }
    if (!isBackground && params.parentSignal) {
      if (params.parentSignal.aborted) {
        onParentAbort()
      } else {
        params.parentSignal.addEventListener('abort', onParentAbort, { once: true })
      }
    }

    const detachParentAbort = (): void => {
      params.parentSignal?.removeEventListener('abort', onParentAbort)
    }

    const promotionDeferred = Promise.withResolvers<void>()
    let settled = false
    let promoted = false

    const budgetGuard = new SubagentBudgetGuard({
      config: params.budget,
      onUsage: (usage) => this.#turnBudget.recordUsage(usage),
      onTimeout: () => {
        if (!timeoutController.signal.aborted) {
          timeoutController.abort(
            new Error(
              `Subagent "${params.profile.id}" active budget timeout (${params.budget.timeoutMs}ms) reached.`
            )
          )
        }
      }
    })

    const existingObservations = this.#treeState.workerObservationsByRunId.get(params.runId)
    const workerObservations = existingObservations ?? new TurnObservations()
    this.#treeState.workerObservationsByRunId.set(params.runId, workerObservations)

    const initialTaint = this.#options.getInitialTaint?.()
    let workerTaint: IfcTaintFlags = {
      privateDataRead: initialTaint?.privateDataRead === true,
      untrustedExternalIngested: initialTaint?.untrustedExternalIngested === true
    }
    const observeWorkerTaint = (delta: IfcTaintFlags): void => {
      workerTaint = mergeTaintSummary(workerTaint, delta)
      this.#options.onTaintObserved?.(workerTaint)
    }

    const workerTelemetry = this.#options.telemetry
      ? createChildTelemetryContext(
          this.#options.telemetry,
          `subagent:${params.profile.id}:${params.workerId}`
        )
      : undefined

    const requiredMemoryPremises = extractRequiredMemoryPremises(params.task, params.premises)
    const sharedPrefixKey = `${this.#options.sessionId}:subagent:${params.profile.id}`

    const buildNestedTools = (
      childRegistryCwd: string | undefined,
      parentRegistry = this.#options.parentRegistry
    ): readonly RegisteredAgentTool[] | undefined => {
      if (
        !params.childCanDelegate ||
        params.profile.canDelegate === undefined ||
        params.profile.canDelegate === false
      ) {
        return undefined
      }
      const nestedMaxDepth = Math.min(this.#effectiveMaxDepth, params.profile.canDelegate.maxDepth)
      const nestedParentRegistry =
        childRegistryCwd !== undefined
          ? parentRegistry.createAttenuatedChild(params.allowedTools, {
              cwd: childRegistryCwd,
              approvalMode: params.effectiveApprovalMode,
              sandboxMode: params.effectiveSandboxMode,
              dontAsk: this.#options.dontAsk
            })
          : parentRegistry.createAttenuatedChild(params.allowedTools, {
              approvalMode: params.effectiveApprovalMode,
              sandboxMode: params.effectiveSandboxMode,
              dontAsk: this.#options.dontAsk
            })

      const nestedCoordinator = new SubagentCoordinator(
        {
          ...this.#options,
          provider: params.workerProvider,
          parentRegistry: nestedParentRegistry,
          parentOrchestrationTools: ORCHESTRATION_TOOL_NAMES.filter((name) =>
            params.allowedTools.includes(name)
          ),
          runStore: this.#runStore,
          eventSink: this.#eventSink,
          parentObservations: workerObservations,
          parentModelKey: params.workerModelKey ?? this.#options.parentModelKey,
          parentApprovalMode: params.effectiveApprovalMode,
          parentSandboxMode: params.effectiveSandboxMode,
          currentDepth: params.delegationDepth,
          maxDelegationDepth: nestedMaxDepth,
          callerCanDelegate: params.profile.canDelegate,
          telemetry: workerTelemetry,
          textGeneration: this.#textGeneration,
          getInitialTaint: () => workerTaint,
          onTaintObserved: observeWorkerTaint,
          parentRunId: params.runId,
          sharedTreeState: this.#treeState
        },
        this.#turnBudget
      )
      return createSubagentTools(nestedCoordinator)
    }

    const executeCore = async (): Promise<SubagentRunOutcome> => {
      try {
        // Stagger fork followers behind worker 0's first settled step (or timeout).
        await params.staggerSlot.waitBeforeStart(workerAbortController.signal)
        workerAbortController.signal.throwIfAborted()

        let outcome: SubagentRunOutcome
        if (params.isWritable) {
          if (!this.#options.worktreePool || !params.ownedPaths) {
            throw new Error(
              `Writable subagent role "${params.profile.id}" requires worktreePool and ownedPaths.`
            )
          }
          outcome = await runWritableSubagent({
            runId: params.runId,
            sessionId: this.#options.sessionId,
            workerId: params.workerId,
            profile: params.profile,
            mainCwd: this.#options.parentRegistry.cwd,
            allowedTools: params.allowedTools,
            ownedPaths: params.ownedPaths,
            mergeMode: params.mergeMode,
            verifyCommand: params.verifyCommand,
            worktreePool: this.#options.worktreePool,
            fileLeases: this.#treeState.fileLeases,
            worktreeBash: {
              ...this.#options.worktreeBash,
              sandboxMode: params.effectiveSandboxMode,
              deniedReadPaths: [
                ...(this.#options.parentRegistry.deniedReadPaths ?? []),
                ...(this.#options.worktreeBash?.deniedReadPaths ?? [])
              ]
            },
            patchOptions: this.#options.patchTransaction,
            authorizeTier1Manifests: this.#options.authorizeTier1Manifests,
            runStore: this.#runStore,
            eventSink: this.#eventSink,
            signal: workerAbortController.signal,
            onRecordUpdated: (record) => {
              latestRecord = record
            },
            now: this.#now,
            buildHistorySnapshot: (runOutcome, timestamp) => ({
              runId: params.runId,
              workerId: params.workerId,
              role: params.profile.id,
              effectiveContextMode: params.effectiveContextMode,
              forkPrefix: structuredClone([...params.forkPrefix]),
              forkTools: params.forkTools,
              forkSessionId: params.forkSessionId,
              forkInputBudgetTokens: params.forkInputBudgetTokens,
              ownedPaths: params.ownedPaths ? [...params.ownedPaths] : undefined,
              verifyCommand: params.verifyCommand,
              messages: structuredClone([...runOutcome.history]),
              updatedAt: timestamp
            }),
            runInsideWorktree: async ({
              worktreeLease,
              worktreeInfo,
              writableInterceptors,
              toolOverrides
            }) => {
              const parentRegistry = this.#options.parentRegistry.withAdditionalDeniedReadPaths(
                worktreeLease.deniedReadPaths
              )
              const createChildRegistry = this.#options.createChildRegistry
              const childDispatcher = createParallelChildDispatcher({
                runId: params.runId,
                workerId: params.workerId,
                profile: params.profile,
                parentToolCallId: params.parentToolCallId,
                delegationDepth: params.delegationDepth,
                parentRegistry,
                createChildRegistry: createChildRegistry
                  ? (request) =>
                      createChildRegistry(request).withAdditionalDeniedReadPaths(
                        worktreeLease.deniedReadPaths
                      )
                  : undefined,
                allowedTools: params.allowedTools,
                approvalMode: params.effectiveApprovalMode,
                sandboxMode: params.effectiveSandboxMode,
                cwd: worktreeLease.worktreePath,
                extraInterceptors: writableInterceptors,
                toolOverrides,
                nestedDelegationTools: buildNestedTools(worktreeLease.worktreePath, parentRegistry),
                dontAsk: this.#options.dontAsk,
                workerObservations,
                parentObservations: this.#options.parentObservations,
                mcpToolCatalog: this.#options.mcpToolCatalog,
                resolveMcpToolAnnotations: this.#options.resolveMcpToolAnnotations,
                getWorkerTaint: () => workerTaint,
                observeWorkerTaint,
                pauseBudgetClock: () => budgetGuard.pauseClock(),
                getRemainingToolCalls: () => budgetGuard.getRemainingToolCalls(),
                onToolCallsExecuted: (count) => budgetGuard.recordToolCalls(count)
              })

              return runUnifiedSubagent({
                runId: params.runId,
                sessionId: this.#options.sessionId,
                workerId: params.workerId,
                profile: params.profile,
                delegationDepth: params.delegationDepth,
                resumed: params.resumed,
                outputFormat: params.outputFormat,
                outputValidator: this.#options.outputValidator,
                requiredMemoryPremises,
                effectiveContextMode: params.effectiveContextMode,
                forkFallbackReason: params.forkFallbackReason,
                forkPrefix: params.forkPrefix,
                forkPrefixTokens: params.forkPrefixTokens,
                forkTools: params.forkTools,
                forkSessionId: params.forkSessionId,
                forkInputBudgetTokens: params.forkInputBudgetTokens,
                ownedPaths: params.ownedPaths,
                verifyCommand: params.verifyCommand,
                initialMessages: params.initialMessages,
                priorUsage: params.priorUsage,
                priorStepsUsed: params.priorStepsUsed,
                budget: params.budget,
                budgetGuard,
                provider: params.workerProvider,
                thinkingEffort: params.workerThinkingEffort,
                cacheRetention: this.#cacheRetention,
                sharedPrefixKey,
                childDispatcher,
                workerObservations,
                parentObservations: this.#options.parentObservations,
                onSpillArtifact: this.#options.onSpillArtifact,
                runStore: this.#runStore,
                eventSink: this.#eventSink,
                signal: workerAbortController.signal,
                timeoutController,
                steeringQueue,
                telemetry: workerTelemetry,
                textGeneration: this.#textGeneration,
                maxAttempts: this.#options.maxAttempts,
                retryDelayMs: this.#options.retryDelayMs,
                worktreeInfo,
                deferSettlement: true,
                onFirstStepSettled: () => params.staggerSlot.markFirstStepSettled(),
                onRecordUpdated: (record) => {
                  latestRecord = record
                },
                now: this.#now
              })
            }
          })
        } else {
          const childDispatcher = createParallelChildDispatcher({
            runId: params.runId,
            workerId: params.workerId,
            profile: params.profile,
            parentToolCallId: params.parentToolCallId,
            delegationDepth: params.delegationDepth,
            parentRegistry: this.#options.parentRegistry,
            createChildRegistry: this.#options.createChildRegistry,
            allowedTools: params.allowedTools,
            approvalMode: params.effectiveApprovalMode,
            sandboxMode: params.effectiveSandboxMode,
            nestedDelegationTools: buildNestedTools(undefined),
            dontAsk: this.#options.dontAsk,
            workerObservations,
            parentObservations: this.#options.parentObservations,
            mcpToolCatalog: this.#options.mcpToolCatalog,
            resolveMcpToolAnnotations: this.#options.resolveMcpToolAnnotations,
            getWorkerTaint: () => workerTaint,
            observeWorkerTaint,
            pauseBudgetClock: () => budgetGuard.pauseClock(),
            getRemainingToolCalls: () => budgetGuard.getRemainingToolCalls(),
            onToolCallsExecuted: (count) => budgetGuard.recordToolCalls(count)
          })

          outcome = await runUnifiedSubagent({
            runId: params.runId,
            sessionId: this.#options.sessionId,
            workerId: params.workerId,
            profile: params.profile,
            delegationDepth: params.delegationDepth,
            resumed: params.resumed,
            outputFormat: params.outputFormat,
            outputValidator: this.#options.outputValidator,
            requiredMemoryPremises,
            effectiveContextMode: params.effectiveContextMode,
            forkFallbackReason: params.forkFallbackReason,
            forkPrefix: params.forkPrefix,
            forkPrefixTokens: params.forkPrefixTokens,
            forkTools: params.forkTools,
            forkSessionId: params.forkSessionId,
            forkInputBudgetTokens: params.forkInputBudgetTokens,
            ownedPaths: params.ownedPaths,
            verifyCommand: params.verifyCommand,
            initialMessages: params.initialMessages,
            priorUsage: params.priorUsage,
            priorStepsUsed: params.priorStepsUsed,
            budget: params.budget,
            budgetGuard,
            provider: params.workerProvider,
            thinkingEffort: params.workerThinkingEffort,
            cacheRetention: this.#cacheRetention,
            sharedPrefixKey,
            childDispatcher,
            workerObservations,
            parentObservations: this.#options.parentObservations,
            onSpillArtifact: this.#options.onSpillArtifact,
            runStore: this.#runStore,
            eventSink: this.#eventSink,
            signal: workerAbortController.signal,
            timeoutController,
            steeringQueue,
            telemetry: workerTelemetry,
            textGeneration: this.#textGeneration,
            maxAttempts: this.#options.maxAttempts,
            retryDelayMs: this.#options.retryDelayMs,
            onFirstStepSettled: () => params.staggerSlot.markFirstStepSettled(),
            onRecordUpdated: (record) => {
              latestRecord = record
            },
            now: this.#now
          })
        }

        // Exit review boundary hook (onAfterDelegate).
        if (this.#options.onAfterDelegate) {
          outcome = await this.runAfterDelegateHook({
            runId: params.runId,
            workerId: params.workerId,
            profile: params.profile,
            parentToolCallId: params.parentToolCallId,
            task: params.promptText,
            isResume: params.resumed,
            delegationDepth: params.delegationDepth,
            allowedTools: params.allowedTools,
            isWritable: params.isWritable,
            ownedPaths: params.ownedPaths,
            outcome,
            signal: workerAbortController.signal
          })
        }

        this.#turnBudget.recordSettlement(outcome.state)
        return outcome
      } catch (error) {
        const ts = this.#now()
        const isAborted = workerAbortController.signal.aborted
        const errMessage = error instanceof Error ? error.message : 'Subagent failed unexpectedly.'
        const finalState: SubagentRunState = isAborted ? 'aborted' : 'failed'
        this.#turnBudget.recordSettlement(finalState)
        const fallbackOutcome: SubagentRunOutcome = {
          runId: params.runId,
          workerId: params.workerId,
          role: params.profile.id,
          state: finalState,
          summary: errMessage,
          error: errMessage,
          usage: params.priorUsage ?? emptySubagentUsage(),
          budget: budgetGuard.snapshot(),
          delegationDepth: params.delegationDepth,
          effectiveContextMode: params.effectiveContextMode,
          forkFallbackReason: params.forkFallbackReason,
          resumed: params.resumed,
          history: params.initialMessages,
          wrapUpTriggered: budgetGuard.wasWrapUpTriggered(),
          compactionsPerformed: 0
        }
        const settledRecord = await this.#runStore.settleRun(params.runId, {
          state: finalState,
          effectiveContextMode: params.effectiveContextMode,
          forkFallbackReason: params.forkFallbackReason,
          budget: fallbackOutcome.budget,
          usage: fallbackOutcome.usage,
          summary: errMessage,
          error: errMessage,
          finishedAt: ts,
          updatedAt: ts,
          history: {
            runId: params.runId,
            workerId: params.workerId,
            role: params.profile.id,
            effectiveContextMode: params.effectiveContextMode,
            forkPrefix: structuredClone([...params.forkPrefix]),
            forkTools: params.forkTools,
            forkSessionId: params.forkSessionId,
            forkInputBudgetTokens: params.forkInputBudgetTokens,
            ownedPaths: params.ownedPaths ? [...params.ownedPaths] : undefined,
            verifyCommand: params.verifyCommand,
            messages: structuredClone([...params.initialMessages]),
            updatedAt: ts
          }
        })
        if (settledRecord) {
          latestRecord = settledRecord
          emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: settledRecord })
        }
        this.appendAndEmitEvent({
          id: `evt_${randomUUID().slice(0, 12)}`,
          runId: params.runId,
          sessionId: this.#options.sessionId,
          workerId: params.workerId,
          role: params.profile.id,
          kind: isAborted ? 'aborted' : 'failed',
          state: finalState,
          message: errMessage,
          timestamp: ts
        })
        return fallbackOutcome
      } finally {
        settled = true
        params.staggerSlot.markFirstStepSettled()
        budgetGuard.dispose()
        detachParentAbort()
        this.#treeState.sessionAbortController.signal.removeEventListener('abort', onSessionAbort)
        this.#treeState.liveHandles.delete(params.runId)
        this.#treeState.semaphore.release(params.runId)
      }
    }

    const promise = executeCore()

    const handle: LiveSubagentHandle = {
      runId: params.runId,
      workerId: params.workerId,
      role: params.profile.id,
      delegationDepth: params.delegationDepth,
      get isBackground() {
        return isBackground
      },
      set isBackground(value: boolean) {
        isBackground = value
      },
      abortController: workerAbortController,
      promise,
      enqueueSteering: (entry) => {
        steeringQueue.push(entry)
      },
      requestWrapUp: (reason) => {
        budgetGuard.requestExternalWrapUp(reason)
        steeringQueue.push({
          id: `wrap_${randomUUID().slice(0, 12)}`,
          message: budgetGuard.buildWrapUpPrompt('stop_wrap_up'),
          disableTools: true,
          createdAt: this.#now()
        })
      },
      promoteToBackground: () => {
        if (this.#options.foregroundOnly || settled || isBackground) return false
        isBackground = true
        promoted = true
        detachParentAbort()
        promotionDeferred.resolve()
        this.appendAndEmitEvent({
          id: `evt_${randomUUID().slice(0, 12)}`,
          runId: params.runId,
          sessionId: this.#options.sessionId,
          workerId: params.workerId,
          role: params.profile.id,
          kind: 'progress',
          state: latestRecord.state,
          message: 'Promoted foreground subagent to background execution.',
          timestamp: this.#now()
        })
        return true
      },
      getRecord: () => structuredClone(latestRecord)
    }

    this.#treeState.liveHandles.set(params.runId, handle)

    const awaitForegroundOrPromotion = async (): Promise<SubagentSpawnEntryResult> => {
      const promoteTimerController = new AbortController()
      if (!isBackground && params.promoteAfterMs !== undefined && params.promoteAfterMs > 0) {
        void this.#delay(params.promoteAfterMs, promoteTimerController.signal)
          .then(() => {
            handle.promoteToBackground()
          })
          .catch(() => {})
      }

      try {
        const raced = await Promise.race([
          promise.then((outcome) => ({ kind: 'settled' as const, outcome })),
          promotionDeferred.promise.then(() => ({ kind: 'promoted' as const }))
        ])
        if (raced.kind === 'promoted') {
          const rec = handle.getRecord()
          return {
            runId: rec.runId,
            workerId: rec.workerId,
            role: rec.role,
            state: rec.state,
            status: 'running_in_background',
            promotedToBackground: promoted,
            delegationDepth: rec.delegationDepth,
            effectiveContextMode: rec.effectiveContextMode,
            forkFallbackReason: rec.forkFallbackReason,
            worktree: rec.worktree
          }
        }
        return this.outcomeToSpawnEntry(raced.outcome)
      } finally {
        if (!promoteTimerController.signal.aborted) {
          promoteTimerController.abort(new Error('Foreground wait settled'))
        }
      }
    }

    return { handle, awaitForegroundOrPromotion }
  }

  private async awaitHandleWithTimeout(
    handle: LiveSubagentHandle,
    timeoutMs: number | undefined,
    signal: AbortSignal | undefined
  ): Promise<SubagentRunOutcome | undefined> {
    if (timeoutMs === undefined && !signal) {
      return handle.promise
    }
    const timerController = new AbortController()
    const onAbort = (): void => {
      timerController.abort(signal?.reason ?? new Error('Wait aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const racers: Array<
        Promise<
          | { readonly kind: 'settled'; readonly outcome: SubagentRunOutcome }
          | { readonly kind: 'timeout' }
          | { readonly kind: 'aborted' }
        >
      > = [handle.promise.then((outcome) => ({ kind: 'settled' as const, outcome }))]
      if (timeoutMs !== undefined && timeoutMs > 0) {
        racers.push(
          this.#delay(timeoutMs, timerController.signal)
            .then(() => ({ kind: 'timeout' as const }))
            .catch(() => ({ kind: 'aborted' as const }))
        )
      }
      if (signal) {
        racers.push(
          new Promise<{ readonly kind: 'aborted' }>((resolveAbort) => {
            if (signal.aborted) {
              resolveAbort({ kind: 'aborted' })
              return
            }
            signal.addEventListener('abort', () => resolveAbort({ kind: 'aborted' }), {
              once: true
            })
          })
        )
      }
      const winner = await Promise.race(racers)
      if (signal?.aborted) signal.throwIfAborted()
      return winner.kind === 'settled' ? winner.outcome : undefined
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (!timerController.signal.aborted) {
        timerController.abort(new Error('Handle wait complete'))
      }
    }
  }

  private async runBeforeDelegateHook(input: {
    readonly runId: string
    readonly workerId: string
    readonly profile: SubagentProfile
    readonly parentToolCallId?: string
    readonly task: string
    readonly isResume: boolean
    readonly delegationDepth: number
    readonly allowedTools: readonly string[]
    readonly approvalMode: ApprovalMode
    readonly sandboxMode: SandboxMode
    readonly isWritable: boolean
    readonly ownedPaths?: readonly string[]
    readonly verifyCommand?: string
    readonly signal: AbortSignal
  }): Promise<{ readonly task: string; readonly ownedPaths?: readonly string[] }> {
    const hook = this.#options.onBeforeDelegate
    if (!hook) return { task: input.task, ownedPaths: input.ownedPaths }

    const rootEvidence = this.#options.getRootEvidence?.() ?? this.#options.rootEvidence
    let decision
    try {
      decision = await hook({
        ...input,
        role: input.profile.id,
        rootEvidence
      })
    } catch (error) {
      if (input.signal.aborted) throw error
      throw new ToolInterceptorBlockedError(
        error instanceof Error
          ? `Delegation blocked by onBeforeDelegate hook: ${error.message}`
          : 'Delegation blocked by onBeforeDelegate hook.'
      )
    }
    input.signal.throwIfAborted()

    if (decision?.action === 'block') {
      throw new ToolInterceptorBlockedError(
        decision.reason || 'Delegation blocked by onBeforeDelegate hook.'
      )
    }
    let nextTask = input.task
    let nextOwnedPaths = input.ownedPaths
    if (decision?.action === 'modify') {
      if (decision.task !== undefined && decision.task.trim()) {
        nextTask = decision.task.trim()
      }
      if (decision.ownedPaths !== undefined) {
        const checked = validateOwnedPaths(decision.ownedPaths, input.profile.id)
        if (!checked.ok) {
          throw new ToolInterceptorBlockedError(checked.message)
        }
        nextOwnedPaths = checked.paths
      }
    }
    return { task: nextTask, ownedPaths: nextOwnedPaths }
  }

  private async runAfterDelegateHook(input: {
    readonly runId: string
    readonly workerId: string
    readonly profile: SubagentProfile
    readonly parentToolCallId?: string
    readonly task: string
    readonly isResume: boolean
    readonly delegationDepth: number
    readonly allowedTools: readonly string[]
    readonly isWritable: boolean
    readonly ownedPaths?: readonly string[]
    readonly outcome: SubagentRunOutcome
    readonly signal: AbortSignal
  }): Promise<SubagentRunOutcome> {
    const hook = this.#options.onAfterDelegate
    if (!hook) return input.outcome

    const rootEvidence = this.#options.getRootEvidence?.() ?? this.#options.rootEvidence
    let decision
    try {
      decision = await hook({
        runId: input.runId,
        workerId: input.workerId,
        role: input.profile.id,
        profile: input.profile,
        parentToolCallId: input.parentToolCallId,
        task: input.task,
        isResume: input.isResume,
        delegationDepth: input.delegationDepth,
        allowedTools: input.allowedTools,
        isWritable: input.isWritable,
        ownedPaths: input.ownedPaths,
        outcome: input.outcome,
        rawReport: input.outcome.rawReport,
        rootEvidence,
        signal: input.signal
      })
    } catch (error) {
      if (input.signal.aborted) throw error
      const reason =
        error instanceof Error
          ? `Subagent return blocked by onAfterDelegate hook: ${error.message}`
          : 'Subagent return blocked by onAfterDelegate hook.'
      return this.applyBlockedExitOutcome(input.outcome, reason)
    }
    input.signal.throwIfAborted()

    if (decision?.action === 'block') {
      return this.applyBlockedExitOutcome(
        input.outcome,
        decision.reason || 'Subagent return blocked by onAfterDelegate hook.'
      )
    }
    if (decision?.action === 'redact') {
      const redacted: SubagentRunOutcome = {
        ...input.outcome,
        summary: decision.summary,
        artifactHandle: undefined,
        structuredOutput: undefined
      }
      await this.#runStore.updateRunProgress(input.runId, {
        summary: decision.summary,
        updatedAt: this.#now()
      })
      return redacted
    }
    return input.outcome
  }

  private async applyBlockedExitOutcome(
    outcome: SubagentRunOutcome,
    reason: string
  ): Promise<SubagentRunOutcome> {
    const ts = this.#now()
    const blocked: SubagentRunOutcome = {
      ...outcome,
      state: 'failed',
      summary: reason,
      error: reason,
      artifactHandle: undefined,
      structuredOutput: undefined
    }
    const existingHistory = await this.#runStore.loadWorkerHistory(outcome.runId)
    if (existingHistory) {
      await this.#runStore.settleRun(outcome.runId, {
        state: 'failed',
        effectiveContextMode: outcome.effectiveContextMode,
        forkFallbackReason: outcome.forkFallbackReason,
        budget: outcome.budget,
        usage: outcome.usage,
        worktree: outcome.worktree,
        summary: reason,
        error: reason,
        finishedAt: ts,
        updatedAt: ts,
        history: existingHistory
      })
    }
    return blocked
  }

  private outcomeToSpawnEntry(outcome: SubagentRunOutcome): SubagentSpawnEntryResult {
    return {
      runId: outcome.runId,
      workerId: outcome.workerId,
      role: outcome.role,
      state: outcome.state,
      status: 'settled',
      summary: outcome.summary,
      artifactHandle: outcome.artifactHandle,
      structuredOutput: outcome.structuredOutput,
      error: outcome.error,
      usage: outcome.usage,
      stepsUsed: outcome.budget.stepsUsed,
      delegationDepth: outcome.delegationDepth,
      effectiveContextMode: outcome.effectiveContextMode,
      forkFallbackReason: outcome.forkFallbackReason,
      worktree: outcome.worktree,
      appliedFiles: outcome.appliedFiles,
      patchCommitted: outcome.patchCommitted,
      patchRolledBack: outcome.patchRolledBack
    }
  }

  private outcomeToSendResult(
    outcome: SubagentRunOutcome,
    delivery: 'steered' | 'resumed'
  ): SubagentSendResult {
    return {
      runId: outcome.runId,
      workerId: outcome.workerId,
      role: outcome.role,
      delivery,
      state: outcome.state,
      summary: outcome.summary,
      artifactHandle: outcome.artifactHandle,
      structuredOutput: outcome.structuredOutput,
      error: outcome.error,
      usage: outcome.usage,
      stepsUsed: outcome.budget.stepsUsed,
      worktree: outcome.worktree
    }
  }

  private appendAndEmitEvent(event: SubagentEventRecord): void {
    void Promise.resolve(this.#runStore.appendEvent(event)).catch(() => {})
    emitEventSafe(this.#eventSink, { type: 'event', event })
  }
}

export { SubagentCoordinator, buildSettledForkPrefix }
