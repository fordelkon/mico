import { randomUUID } from 'node:crypto'
import { createChildTelemetryContext, TextGeneration } from '@mico/agent-core'
import type { CacheRetention } from '@mico/ai-providers'
import {
  attenuateApprovalMode,
  attenuateSandboxMode,
  canDelegateAtDepth,
  getSubagentSharingIssues,
  hasMutatingSubagentTool,
  type IfcTaintFlags,
  MAX_DELEGATION_DEPTH,
  resolveEffectiveMaxDelegationDepth,
  type SendAgentInput,
  type SpawnAgentSpec,
  type SubagentEventRecord,
  type SubagentRunRecord,
  type SubagentRunState,
  type SubagentWorktreeInfo,
  type WaitAgentsInput
} from '@mico/protocol'
import { SendAgentInputSchema } from '@mico/protocol/schemas'
import { TurnObservations } from '../../context/observations/projection-state'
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
import type { ListSubagentRunsFilter, SubagentRunStorePort } from '../../ports/subagent-run-store'
import { snapshotWorkerHistory } from './state/worker-history'
import { emitEventSafe, publishActivity } from './state/worker-events'
import type { ToolOperation } from '../../ports/tool-contract'
import { redactSecrets } from '../../governance/security/secret-redactor'
import { type RegisteredAgentTool, ToolValidationError } from '../../tools/core/contract'
import { createWorkerTree, drainWorkerTree, trackLaunches } from './state/worker-tree'
import { inspectWorktreeDiff } from '../isolation/worktree-pool'
import { AgentCoordination, ensureCurrent } from './communication/worker-communication'
import { SubagentBudgetGuard, SubagentTurnBudget } from './policies/budget-guard'
import { createWorkerSettlement } from './execution/worker-settlement'
import { executeWorker, type WorkerRun } from './execution/worker-executor'
import {
  createForkStaggerPlan,
  defaultAbortableDelay,
  immediateForkSlot,
  type ForkStaggerSlot
} from './planning/fork-stagger'
import { InMemorySubagentRunStore } from './state/in-memory-run-store'
import { TaskGraphSync } from './state/task-graph-sync'
import { validateSubagentPremises } from './policies/premise-guard'
import { createSubagentTools } from './tools'
import {
  DEFAULT_MAX_DELEGATION_DEPTH,
  emptySubagentUsage,
  isSettledSubagentState,
  type LiveSubagentHandle,
  mergeTaintSummary,
  type SharedOrchestrationTreeState,
  type SteeringMessageItem,
  type SubagentCoordinatorOptions,
  type SubagentRunOutcome
} from './types'
import type { WorkerMessage } from './communication/worker-mailbox'
import { discardRetainedWorktree, mergeRetainedWorktree } from './state/worktree-review'

import {
  LaunchPlanner,
  ORCHESTRATION_TOOL_NAMES,
  type PreparedLaunchSpec
} from './planning/launch-planner'
import { hasOtherActiveLeaseOverlap, validateOwnedPaths } from './planning/workspace-plan'

const WAIT_ANY_COALESCE_MS = 50
const DEFAULT_DECISION_TIMEOUT_MS = 120_000

function batchLimit(batch?: number, assignment?: number): number | undefined {
  if (batch === undefined || assignment === undefined) return batch ?? assignment
  return Math.min(batch, assignment)
}

/** Owns worker admission, live control and cancellation across the delegation tree. */
class SubagentCoordinator implements AgentOrchestrationPort {
  readonly #options: SubagentCoordinatorOptions
  readonly #planner: LaunchPlanner
  readonly #runStore: SubagentRunStorePort
  readonly #eventSink?: SubagentEventSink
  readonly #treeState: SharedOrchestrationTreeState
  readonly #taskGraph: TaskGraphSync
  // The tree spans multiple turns. Live updates belong only to the originating coordinator.
  readonly #coordination: AgentCoordination
  readonly #turnBudget: SubagentTurnBudget
  readonly #currentDepth: number
  readonly #effectiveMaxDepth: number
  readonly #cacheRetention: CacheRetention
  readonly #textGeneration: TextGeneration
  readonly #now: () => number
  readonly #delay: NonNullable<SubagentCoordinatorOptions['delay']>
  #parentSteering?: AbortController

  constructor(
    options: SubagentCoordinatorOptions,
    turnBudget = new SubagentTurnBudget(options.turnLimits)
  ) {
    this.#options = options
    this.#turnBudget = turnBudget
    this.#runStore = options.runStore ?? new InMemorySubagentRunStore()
    this.#eventSink = options.eventSink
    this.#currentDepth = options.currentDepth ?? 0
    this.#effectiveMaxDepth = resolveEffectiveMaxDelegationDepth(
      options.maxDelegationDepth ?? DEFAULT_MAX_DELEGATION_DEPTH,
      options.callerCanDelegate
    )
    this.#cacheRetention = options.cacheRetention ?? 'short'
    this.#textGeneration = options.textGeneration ?? new TextGeneration()
    this.#now = options.now ?? (() => Date.now())
    this.#coordination = new AgentCoordination(
      options.coordination === true && !options.onAfterDelegate && this.#currentDepth === 0,
      this.#runStore,
      (event) => emitEventSafe(this.#eventSink, { type: 'event', event }),
      this.#now
    )
    this.#delay = options.delay ?? defaultAbortableDelay
    this.#treeState = options.sharedTreeState ?? createWorkerTree(options)
    this.#planner = new LaunchPlanner(
      options,
      this.#treeState,
      this.#effectiveMaxDepth,
      this.#coordination.enabled
    )
    this.#taskGraph = new TaskGraphSync(options, this.#runStore, this.#treeState)
  }

  isVerifiedTaskReceipt(receiptId: string, expectedNodeId?: string): boolean {
    return this.#taskGraph.isVerifiedTaskReceipt(receiptId, expectedNodeId)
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

  get settlementRevision(): number {
    return this.#treeState.settlementRevision ?? 0
  }

  private bumpSettlementRevision(): void {
    this.#treeState.settlementRevision = (this.#treeState.settlementRevision ?? 0) + 1
  }

  private reserveLaunches(runIds: readonly string[], signal?: AbortSignal): () => void {
    // Review can outlive either the parent request or the entire session.
    signal?.throwIfAborted()
    if (this.#treeState.sessionAbortController.signal.aborted) {
      throw new ToolValidationError('Subagent coordinator is draining and cannot launch workers.')
    }
    this.#turnBudget.reserve(runIds, this.#treeState.semaphore)

    return trackLaunches(this.#treeState, runIds.length)
  }

  spawnOperation(input: SpawnAgentRequest): ToolOperation {
    this.#turnBudget.assertAvailable(input.agents?.length ?? 1, this.#treeState.semaphore)
    const specs = input.agents ?? [input]
    const syncNodesById = this.#taskGraph.preview(specs)
    if (syncNodesById === 'unknown') return { kind: 'unknown' }
    const roles = new Set<string>()
    const paths = new Set<string>()
    for (const spec of specs) {
      const taskNode = spec.taskNodeId ? syncNodesById?.get(spec.taskNodeId.trim()) : undefined
      const { profile, isWritable, ownedPaths } = this.#planner.resolveLaunchScope(spec, taskNode)
      if (!isWritable) continue
      roles.add(profile.id)
      if (ownedPaths) {
        for (const path of ownedPaths) paths.add(path)
      }
    }
    return roles.size === 0
      ? { kind: 'read-only' }
      : { kind: 'delegate-writable', role: [...roles].join(', '), ownedPaths: [...paths] }
  }

  private ownsRun(run: SubagentRunRecord): boolean {
    if (run.sessionId !== this.#options.sessionId) return false
    // The root can resume work across turns. A nested coordinator controls its own children.
    if (this.#currentDepth === 0) return true
    const owner = this.#options.parentRunId ?? this.#options.getParentRunId?.()
    return (
      owner !== undefined &&
      run.parentRunId === owner &&
      run.delegationDepth === this.#currentDepth + 1
    )
  }

  private requireOwnedRun(
    runId: string,
    run: SubagentRunRecord | null | undefined
  ): SubagentRunRecord {
    if (!run || !this.ownsRun(run)) {
      throw new ToolValidationError(`Unknown subagent runId "${runId}".`)
    }
    return run
  }

  private getOwnedLiveHandle(runId: string): LiveSubagentHandle | undefined {
    const live = this.#treeState.liveHandles.get(runId)
    return live && this.ownsRun(live.getRecord()) ? live : undefined
  }

  private async checkCoordinationScope(runId: string): Promise<void> {
    if (!this.#runStore.canCoordinate) return
    const rootRunId =
      this.#options.getParentRunId?.() ??
      (this.#currentDepth === 0 ? this.#options.parentRunId : undefined)
    if (!(await this.#runStore.canCoordinate(runId, rootRunId))) {
      throw new ToolValidationError(
        'This assignment is unavailable in the current conversation branch or profile.'
      )
    }
  }

  private async finishBeforeResume(live: LiveSubagentHandle, signal?: AbortSignal): Promise<void> {
    // A review hook can itself call SendAgent. Never wait on a hook that may depend on us.
    if (!isSettledSubagentState(live.getRecord().state)) {
      throw new ToolValidationError(
        `Subagent "${live.runId}" is finishing. The message was not sent. Use WaitAgents, then retry SendAgent.`
      )
    }
    // The terminal snapshot precedes lease and slot release. Re-enter through normal admission.
    await this.awaitHandleWithTimeout(live, undefined, signal)
  }

  async sendOperation(runId: string): Promise<ToolOperation> {
    if (this.#runStore.canCoordinate) await this.checkCoordinationScope(runId)
    const live = this.getOwnedLiveHandle(runId)
    if (live?.acceptingSteering === false) {
      await this.finishBeforeResume(live)
      return this.sendOperation(runId)
    }
    const record = this.requireOwnedRun(
      runId,
      live?.getRecord() ?? (await this.#runStore.getRun(runId))
    )
    if (!live && isSettledSubagentState(record.state)) {
      this.#turnBudget.assertAvailable(1, this.#treeState.semaphore)
    }
    const profile = this.#planner.findProfile(record.role)
    if (!profile) return { kind: 'unknown' }
    const { allowedTools } = this.#planner.resolveChildTools(profile, record.delegationDepth)
    const isWritable =
      record.isolationMode === 'worktree' ||
      record.isolationMode === 'shared-workspace' ||
      hasMutatingSubagentTool(allowedTools)
    if (!isWritable) {
      return { kind: 'read-only' }
    }
    const history = live ? undefined : await this.#runStore.loadWorkerHistory(runId)
    const rawOwned = history?.ownedPaths ?? record.worktree?.ownedPaths
    if (rawOwned === undefined) {
      return { kind: 'delegate-writable', role: profile.id, ownedPaths: [] }
    }
    const owned = validateOwnedPaths(rawOwned, profile.id)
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
      ? input.agents.map((spec) => ({
          ...spec,
          sandboxMode: input.sandboxMode
            ? attenuateSandboxMode(input.sandboxMode, spec.sandboxMode)
            : spec.sandboxMode,
          approvalMode: input.approvalMode
            ? attenuateApprovalMode(input.approvalMode, spec.approvalMode)
            : spec.approvalMode,
          maxSteps: batchLimit(input.maxSteps, spec.maxSteps),
          timeoutMs: batchLimit(input.timeoutMs, spec.timeoutMs)
        }))
      : [{ ...input, task: input.task ?? '' }]

    if (specs.length === 0) {
      throw new ToolValidationError('SpawnAgent requires at least one agent specification.')
    }

    const [sharingIssue] = getSubagentSharingIssues(specs)
    if (sharingIssue) throw new ToolValidationError(sharingIssue.message)
    const sharing = specs.some((spec) => spec.shareFrom?.length)
    if (sharing && (!this.#coordination.enabled || this.#options.foregroundOnly)) {
      throw new ToolValidationError(
        'This turn cannot share live evidence. Delegate without shareFrom.'
      )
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

    // Validate any TaskGraph bindings up front before allocating worker slots.
    const taskNodesByIndex = specs.some((spec) => spec.taskNodeId !== undefined)
      ? await this.#taskGraph.resolveBindings(specs, context?.signal)
      : undefined

    const managed = this.#coordination.mailbox.interactive && context?.receiveMessages === true
    const background =
      !this.#options.foregroundOnly && (input.background === true || input.detached === true)
    const promoteOnMessage =
      !this.#options.foregroundOnly &&
      context?.receiveMessages === true &&
      !background &&
      (managed || input.background === undefined)
    const promoteAfterMs = this.#options.foregroundOnly
      ? undefined
      : (input.foregroundPromoteAfterMs ?? this.#options.foregroundPromoteAfterMs)

    this.#turnBudget.assertAvailable(specs.length, this.#treeState.semaphore)
    // Stage every spec concurrently (preserving deterministic run ID allocation order),
    // then resolve batch-level isolation/conflict auto-upgrade and build final launch prompts.
    const staged = await Promise.all(
      specs.map((spec, i) =>
        this.#planner.stageLaunchSpec(
          i,
          spec,
          taskNodesByIndex?.get(i),
          input.maxOutputTokens,
          context?.parentToolCallId,
          context?.signal
        )
      )
    )
    const prepared = this.#planner.finalizePreparedSpecs(staged, { background })

    if (sharing) {
      const sources = new Set(specs.flatMap((spec) => spec.shareFrom ?? []))
      const controls = this.#options.parentOrchestrationTools
      if (
        (!background && !promoteOnMessage) ||
        !controls?.includes('SendAgent') ||
        !(controls.includes('SpawnAgent') || controls.includes('WaitAgents')) ||
        prepared.some(
          ({ spec, profile, effectiveContextMode }) =>
            (spec.shareFrom?.length || (spec.key && sources.has(spec.key))) &&
            (!profile.allowedTools.includes('MessageParent') ||
              (!background && effectiveContextMode === 'fork'))
        )
      ) {
        throw new ToolValidationError(
          'Sharing requires linked workers with MessageParent. Use isolated workers or an eligible background batch.'
        )
      }
    }

    // Build fork stagger plan (when >= 2 cold-cache fork workers share a parent prefix digest).
    const staggerPlan = createForkStaggerPlan(
      prepared.map((item) => ({
        index: item.index,
        effectiveContextMode: item.effectiveContextMode,
        prefixDigest: item.forkPrefixDigest,
        prefixCacheWarm: item.prefixCacheWarm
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
    this.#coordination.prepareBatch(prepared)
    const registrations = await Promise.all(
      prepared.map(async (item, idx) => {
        try {
          return await this.launchPreparedWorker(item, staggerPlan[idx], {
            background,
            promoteOnMessage,
            detached: background && input.detached === true,
            promoteAfterMs,
            parentToolCallId: context?.parentToolCallId,
            parentSignal: context?.signal
          })
        } catch (error) {
          this.#coordination.disconnect(item.runId)
          this.#turnBudget.cancelReservation(item.runId, this.#treeState.semaphore)
          // A failed fork leader cannot warm the cache or release followers from its run loop.
          staggerPlan[idx].markFirstStepSettled()
          if (
            context?.signal?.aborted ||
            this.#treeState.sessionAbortController.signal.aborted ||
            (error instanceof Error && error.name === 'AbortError')
          ) {
            throw error
          }
          return { item, error }
        } finally {
          finishLaunch()
        }
      })
    )

    // A sibling's registration failure cannot undo a live worker. Keep its ID for wait/stop.
    const launched = registrations.filter((entry) => 'handle' in entry)
    const failed = registrations.filter((entry) => 'error' in entry)
    if (!launched.length) throw failed[0].error

    // A foreground batch shares one tool result. Release the whole batch when a
    // child needs the parent, including updates or steering sent while siblings registered.
    const awaitBatch = async () => {
      const promoteBatch = (): void => {
        if (context?.signal?.aborted) return
        for (const { handle } of launched) handle.promoteToBackground()
      }
      const unsubscribe = promoteOnMessage
        ? this.watchParentInput(new Set(launched.map(({ handle }) => handle.runId)), promoteBatch)
        : undefined
      if (
        !this.#options.foregroundOnly &&
        this.#currentDepth === 0 &&
        this.#parentSteering?.signal.aborted
      ) {
        promoteBatch()
      }
      try {
        return await Promise.all(launched.map((entry) => entry.awaitForegroundOrPromotion()))
      } finally {
        unsubscribe?.()
      }
    }
    const results =
      background && !this.#treeState.sessionAbortController.signal.aborted
        ? launched.map((entry): SubagentSpawnEntryResult => {
            const rec = entry.handle.getRecord()
            return {
              runId: rec.runId,
              role: rec.role,
              taskNodeId: rec.taskNodeId,
              state: rec.state,
              status: 'running_in_background',
              delegationDepth: rec.delegationDepth,
              effectiveContextMode: rec.effectiveContextMode,
              forkFallbackReason: rec.forkFallbackReason,
              worktree: rec.worktree
            }
          })
        : await awaitBatch()
    const runs = results.map((result, index) => {
      const assignmentId = launched[index].handle.getRecord().assignmentId
      const key = prepared.find((item) => item.runId === result.runId)?.spec.key
      return { ...result, ...(assignmentId && { assignmentId }), ...(key && { key }) }
    })
    if (!failed.length) return { runs }
    return {
      runs,
      launchErrors: failed.map(({ item, error }) => {
        const reason = error instanceof Error ? redactSecrets(error.message).text.trim() : ''
        const failure = {
          index: item.index,
          role: item.profile.id,
          error: reason.slice(0, 4_096) || 'Worker registration failed.'
        }
        return item.spec.title ? { ...failure, title: item.spec.title } : failure
      })
    }
  }

  async send(input: SendAgentInput, context?: AgentCallContext): Promise<SubagentSendResult> {
    context?.signal?.throwIfAborted()
    const runId = input.runId.trim()
    const message = input.message.trim()
    if (!runId || !message) {
      throw new ToolValidationError('SendAgent requires non-empty runId and message.')
    }

    const checked = SendAgentInputSchema.safeParse(input)
    if (!checked.success) throw new ToolValidationError(checked.error.issues[0].message)
    input = checked.data
    if (this.#runStore.canCoordinate) await this.checkCoordinationScope(runId)
    context?.signal?.throwIfAborted()
    const liveHandle = this.getOwnedLiveHandle(runId)
    if (liveHandle) ensureCurrent(input, liveHandle.getRecord())
    if (input.replyTo !== undefined && !liveHandle?.acceptingSteering) {
      throw new ToolValidationError('This worker is no longer waiting for an answer.')
    }
    const strict = this.#coordination.enabled || !!input.intent || !!input.assignmentId
    if (liveHandle?.acceptingSteering === false) {
      if (strict && input.intent !== 'resume')
        throw new ToolValidationError('The worker has finished. Use resume for a new assignment.')
      await this.finishBeforeResume(liveHandle, context?.signal)
    } else if (liveHandle) {
      const messageId = await this.#coordination.deliver(liveHandle, input, context)
      const assignmentId = liveHandle.getRecord().assignmentId
      const receipt = { ...(messageId && { messageId }), ...(assignmentId && { assignmentId }) }
      if (input.wait === true) {
        const outcome = await this.awaitHandleWithTimeout(
          liveHandle,
          input.timeoutMs,
          context?.signal,
          this.#coordination.mailbox.interactive
        )
        if (outcome) {
          return { ...this.outcomeToSendResult(outcome, 'steered'), ...receipt }
        }
      }
      return {
        runId,
        role: liveHandle.role,
        ...receipt,
        delivery: 'steered',
        state: liveHandle.getRecord().state
      }
    }

    // Durable full-history resume for any settled run.
    if (this.#treeState.sessionAbortController.signal.aborted) {
      throw new ToolValidationError('Subagent coordinator is draining and cannot resume runs.')
    }
    const existingRun = this.requireOwnedRun(runId, await this.#runStore.getRun(runId))
    ensureCurrent(input, existingRun)
    if (strict && input.intent !== 'resume') {
      throw new ToolValidationError(
        'Only an explicit resume can start a new assignment on a settled worker.'
      )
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

    const plan = await this.#planner.prepareResume(existingRun, historySnapshot, message, context)
    const { ownedPaths, mergeMode } = plan
    const useWorktree = plan.isolationMode === 'worktree'

    const managed = this.#coordination.mailbox.interactive && context?.receiveMessages === true
    const background =
      !this.#options.foregroundOnly && (input.wait === false || (managed && input.wait !== true))
    // Recheck after async approval. Keep the worktree checks and reservation synchronous.
    if (this.#runStore.canCoordinate) await this.checkCoordinationScope(runId)
    const current = this.requireOwnedRun(runId, await this.#runStore.getRun(runId))
    if (
      current.assignmentId !== existingRun.assignmentId ||
      current.state !== existingRun.state ||
      current.worktree?.worktreePath !== existingRun.worktree?.worktreePath ||
      current.worktree?.state !== existingRun.worktree?.state ||
      current.finishedAt !== existingRun.finishedAt ||
      current.budget.stepsUsed !== existingRun.budget.stepsUsed
    ) {
      throw new ToolValidationError(
        'The assignment changed during review. Check the latest worker state.'
      )
    }
    if (useWorktree && this.#options.worktreePool?.isDeciding(existingRun.runId)) {
      throw new ToolValidationError(
        'A worktree decision is in progress. Wait before resuming this worker.'
      )
    }
    const previous = existingRun.worktree
    if (previous?.state === 'ready_for_merge' || previous?.state === 'conflict') {
      const retained = this.#options.worktreePool?.get(existingRun.runId)
      if (!useWorktree || !retained || retained.worktreePath !== previous.worktreePath) {
        throw new ToolValidationError(
          'Cannot resume without the original writable worktree. Start a new worker and check the current files.'
        )
      }
    }
    const allowOverlappingWorktree =
      useWorktree &&
      mergeMode === 'manual' &&
      (ownedPaths === undefined ||
        hasOtherActiveLeaseOverlap(this.#treeState.fileLeases, existingRun.runId, ownedPaths))
    const finishLaunch = this.reserveLaunches([runId], context?.signal)
    const launched = await this.executeWorkerRun({
      ...plan,
      runId,
      task: existingRun.task,
      resumeMessage: message,
      resumeHistory: historySnapshot,
      resumeSource: context?.source ?? 'parent',
      delegationDepth: existingRun.delegationDepth,
      resumed: true,
      allowOverlappingWorktree,
      priorUsage: existingRun.usage,
      priorStepsUsed: existingRun.budget.stepsUsed,
      existingRecord: existingRun,
      staggerSlot: immediateForkSlot(0),
      background,
      promoteOnMessage: managed,
      detached: !background && input.timeoutMs !== undefined,
      parentToolCallId: context?.parentToolCallId,
      parentSignal: context?.signal
    })
      .catch((error) => {
        this.#coordination.disconnect(runId)
        this.#turnBudget.cancelReservation(runId, this.#treeState.semaphore)
        throw error
      })
      .finally(finishLaunch)

    const assignmentId = launched.handle.getRecord().assignmentId
    const assignment = assignmentId ? { assignmentId } : {}
    if (background && !this.#treeState.sessionAbortController.signal.aborted) {
      return {
        ...assignment,
        runId,
        role: existingRun.role,
        delivery: 'resumed',
        state: launched.handle.getRecord().state
      }
    }

    const outcome = await this.awaitHandleWithTimeout(
      launched.handle,
      this.#options.foregroundOnly ? undefined : input.timeoutMs,
      context?.signal,
      managed
    )
    if (outcome) {
      return { ...this.outcomeToSendResult(outcome, 'resumed'), ...assignment }
    }
    // A timed-out caller no longer owns the worker. Route its result through background notices.
    if (!launched.handle.isBackground && !launched.handle.promoteToBackground()) {
      // Settlement won the race with promotion, so no background notice will be published.
      return {
        ...this.outcomeToSendResult(await launched.handle.promise, 'resumed'),
        ...assignment
      }
    }
    return {
      ...assignment,
      runId,
      role: existingRun.role,
      delivery: 'resumed',
      state: launched.handle.getRecord().state
    }
  }

  setParentSteeringPending(pending: boolean): void {
    if (pending) {
      ;(this.#parentSteering ??= new AbortController()).abort()
      this.promoteForegroundWorkers()
    } else {
      this.#parentSteering = undefined
    }
  }

  private watchParentInput(runIds: ReadonlySet<string>, wake: () => void): () => void {
    const interactive = this.#coordination.mailbox.interactive
    const unsubscribe = this.#coordination.mailbox.subscribe(runIds, wake, interactive)
    if (!interactive) return unsubscribe
    const steering = (this.#parentSteering ??= new AbortController()).signal
    if (steering.aborted) wake()
    else steering.addEventListener('abort', wake, { once: true })
    return () => {
      unsubscribe()
      steering.removeEventListener('abort', wake)
    }
  }

  openParentTurn(canReply: () => boolean, hasReport: () => boolean): () => void {
    if (this.#options.managedDelegation) this.#coordination.mailbox.open(canReply, hasReport)
    return () =>
      this.#coordination.mailbox.close((id) => {
        this.getOwnedLiveHandle(id)?.abortController.abort(
          new Error('Parent turn ended before answering.')
        )
      })
  }

  pendingWorkerMessages(): WorkerMessage[] {
    return this.#coordination.mailbox.pending()
  }

  acknowledgeWorkerMessages(messages: Iterable<WorkerMessage>): void {
    this.#coordination.mailbox.acknowledge(messages)
  }

  takeWorkerMessages(): WorkerMessage[] {
    return this.#coordination.mailbox.take()
  }

  hasWorkerMessages(): boolean {
    return this.#coordination.mailbox.hasMessages
  }

  private pauseForDecision(runId: string): void {
    const live = this.getOwnedLiveHandle(runId)
    if (!live?.acceptingSteering || !this.#coordination.mailbox.unanswered.includes(runId)) return
    this.#coordination.pauseForDecision(runId)
    live.requestWrapUp(
      'Parent could not resolve the question. Report the blocker and completed work.'
    )
  }

  finishUnansweredQuestions(): void {
    // A final answer after reading an unresolved question ends the dialogue.
    // Collect partial evidence instead of waiting on each other.
    if (!this.#coordination.mailbox.hasMessages && !this.#parentSteering?.signal.aborted) {
      for (const id of this.#coordination.mailbox.unanswered) this.pauseForDecision(id)
    }
  }

  /** Wait without consuming messages or taking ownership of earlier turns' workers. */
  waitForWorkerActivity(signal: AbortSignal): Promise<void> {
    return this.#coordination.mailbox.waitForActivity(
      signal,
      (this.#parentSteering ??= new AbortController()).signal
    )
  }

  async wait(input: WaitAgentsInput, context?: AgentCallContext): Promise<SubagentWaitResult> {
    context?.signal?.throwIfAborted()
    const automatic =
      this.#options.managedDelegation && context?.receiveMessages && !input.runIds.length
    const uniqueIds = automatic
      ? this.#coordination.mailbox.targets()
      : new Set(input.runIds.map((id) => id.trim()).filter(Boolean))
    if (!automatic && uniqueIds.size === 0) {
      throw new ToolValidationError('WaitAgents requires at least one non-empty runId.')
    }
    const mode = input.mode ?? 'all'

    const collectSnapshot = async (
      watch?: Promise<SubagentRunOutcome>[]
    ): Promise<{
      readonly completed: SubagentRunRecord[]
      readonly pending: SubagentRunRecord[]
    }> => {
      const orderedIds = [...uniqueIds]
      // A worker can settle and unregister while the store returns an earlier snapshot.
      const liveBefore = new Map<string, LiveSubagentHandle | undefined>()
      for (const id of orderedIds) {
        liveBefore.set(id, this.getOwnedLiveHandle(id))
      }
      const storedById: ReadonlyMap<string, SubagentRunRecord | null | undefined> = this.#runStore
        .getRunsByIds
        ? await this.#runStore.getRunsByIds(orderedIds)
        : new Map(
            await Promise.all(
              orderedIds.map(async (id) => [id, await this.#runStore.getRun(id)] as const)
            )
          )
      const completed: SubagentRunRecord[] = []
      const pending: SubagentRunRecord[] = []
      for (const id of orderedIds) {
        const live = liveBefore.get(id)
        const stored = storedById.get(id) ?? null
        const record = this.requireOwnedRun(id, stored ?? live?.getRecord())
        if (isSettledSubagentState(record.state)) {
          completed.push(record)
        } else {
          pending.push(record)
          const handle = live ?? this.getOwnedLiveHandle(id)
          if (handle && watch) watch.push(handle.promise)
        }
      }
      return { completed, pending }
    }

    const activePromises: Promise<SubagentRunOutcome>[] = []
    const initial = await collectSnapshot(activePromises)
    context?.signal?.throwIfAborted()
    const result = (snapshot: typeof initial, timedOut: boolean): SubagentWaitResult => {
      const messages = context?.receiveMessages
        ? this.#coordination.mailbox.take(uniqueIds, automatic)
        : []
      return messages.length
        ? { ...snapshot, timedOut: false, messages }
        : { ...snapshot, timedOut }
    }
    if (
      activePromises.length === 0 ||
      (mode === 'any' &&
        (initial.completed.length > 0 || (automatic && this.#coordination.mailbox.hasReport)))
    ) {
      return result(initial, false)
    }

    // Steering may have arrived during validation or the initial status reads.
    const steering =
      context?.receiveMessages && this.#currentDepth === 0
        ? (this.#parentSteering ??= new AbortController()).signal
        : undefined
    if (steering?.aborted) return { ...result(initial, false), interrupted: true }

    let unsettledCount = activePromises.length
    const allWatchedSettled = Promise.withResolvers<'all_settled'>()
    if (mode === 'any' && activePromises.length > 1) {
      for (const promise of activePromises) {
        void promise.finally(() => {
          unsettledCount -= 1
          if (unsettledCount <= 0) {
            allWatchedSettled.resolve('all_settled')
          }
        })
      }
    }

    const waitTarget =
      mode === 'any'
        ? Promise.race(activePromises).then(() => 'settled' as const)
        : Promise.allSettled(activePromises).then(() => 'settled' as const)

    const waitStartedAt = this.#now()
    let timedOut: boolean
    const timer = new AbortController()
    const coalesceTimer = new AbortController()
    const cancelled = Promise.withResolvers<'aborted'>()
    const onAbort = (): void => cancelled.resolve('aborted')
    context?.signal?.addEventListener('abort', onAbort, { once: true })
    const update = Promise.withResolvers<'message' | 'steering'>()
    const onSteering = (): void => update.resolve('steering')
    steering?.addEventListener('abort', onSteering, { once: true })
    const unsubscribe = context?.receiveMessages
      ? this.#coordination.mailbox.subscribe(uniqueIds, () => update.resolve('message'), true)
      : undefined

    let interrupted: boolean
    try {
      const racers: Array<Promise<'settled' | 'timeout' | 'aborted' | 'message' | 'steering'>> = [
        waitTarget,
        update.promise,
        cancelled.promise
      ]
      if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
        racers.push(
          this.#delay(input.timeoutMs, timer.signal)
            .then(() => 'timeout' as const)
            .catch(() => 'aborted' as const)
        )
      }
      const winner = await Promise.race(racers)
      context?.signal?.throwIfAborted()
      timedOut = winner === 'timeout'
      interrupted = winner === 'steering'

      // When waiting in `mode: 'any'` across >= 2 siblings and one worker settles while
      // siblings remain in flight, drain rapid sibling completions over a bounded micro-window
      // (`min(50ms, remainingTimeout)`) unless steering, cancellation, or a pending question fires.
      if (
        winner === 'settled' &&
        mode === 'any' &&
        activePromises.length > 1 &&
        unsettledCount > 0 &&
        !steering?.aborted &&
        !context?.signal?.aborted &&
        !(context?.receiveMessages && this.#coordination.mailbox.unanswered.length > 0)
      ) {
        const remainingTimeoutMs =
          input.timeoutMs !== undefined && input.timeoutMs > 0
            ? Math.max(0, input.timeoutMs - Math.max(0, this.#now() - waitStartedAt))
            : WAIT_ANY_COALESCE_MS
        const coalesceMs = Math.min(WAIT_ANY_COALESCE_MS, remainingTimeoutMs)
        if (coalesceMs > 0) {
          const drainWinner = await Promise.race([
            allWatchedSettled.promise,
            update.promise,
            cancelled.promise,
            defaultAbortableDelay(coalesceMs, coalesceTimer.signal)
              .then(() => 'window_elapsed' as const)
              .catch(() => 'window_elapsed' as const)
          ])
          context?.signal?.throwIfAborted()
          if (drainWinner === 'steering') {
            interrupted = true
          }
        }
      }
    } finally {
      steering?.removeEventListener('abort', onSteering)
      unsubscribe?.()
      context?.signal?.removeEventListener('abort', onAbort)
      timer.abort(new Error('WaitAgents finished'))
      coalesceTimer.abort(new Error('WaitAgents coalesce finished'))
    }

    const finalSnapshot = await collectSnapshot()
    context?.signal?.throwIfAborted()
    const output = result(finalSnapshot, timedOut)
    return interrupted ? { ...output, interrupted: true } : output
  }

  async stop(input: StopAgentRequest, context?: AgentCallContext): Promise<SubagentStopResult> {
    context?.signal?.throwIfAborted()
    const runId = input.runId.trim()
    const mode = input.mode ?? 'abort'
    const reason = input.reason?.trim()

    const live = this.getOwnedLiveHandle(runId)
    if (live) {
      if (mode === 'wrap_up') live.requestWrapUp(reason)
      else
        live.abortController.abort(new Error(reason ?? `Subagent "${runId}" stopped by StopAgent.`))
    }

    const worker = live
      ? await live.promise
      : this.requireOwnedRun(runId, await this.#runStore.getRun(runId))

    // A stopped worker may already have cleaned up its own worktree.
    const pool = this.#options.worktreePool
    let worktreeDiscarded: boolean | undefined
    if (input.discardWorktree && pool) {
      worktreeDiscarded = pool.get(worker.runId)
        ? (await this.discardWorktree(runId, reason)).discarded
        : false
    }
    return {
      runId,
      mode,
      state: worktreeDiscarded ? 'discarded' : worker.state,
      summary: worker.summary,
      worktreeDiscarded
    }
  }

  async list(filter?: ListSubagentRunsFilter): Promise<readonly SubagentRunRecord[]> {
    const { sessionId } = this.#options
    if (filter?.sessionId !== undefined && filter.sessionId !== sessionId) return []
    const runs = await this.#runStore.listRuns({ ...filter, sessionId })
    return this.#currentDepth === 0 ? runs : runs.filter((run) => this.ownsRun(run))
  }

  promoteToBackground(runId: string): boolean {
    const live = this.getOwnedLiveHandle(runId.trim())
    if (!live) return false
    return live.promoteToBackground()
  }

  promoteForegroundWorkers(): number {
    if (this.#options.foregroundOnly) return 0
    let promoted = 0
    for (const handle of this.#treeState.liveHandles.values()) {
      if (
        this.ownsRun(handle.getRecord()) &&
        !handle.isBackground &&
        handle.promoteToBackground()
      ) {
        promoted += 1
      }
    }
    return promoted
  }

  async inspectWorktreeDiff(
    runId: string,
    options?: InspectWorktreeDiffRequest
  ): Promise<SubagentWorktreeDiffResult> {
    if (!this.#options.worktreePool) {
      throw new ToolValidationError('Worktree pool is not configured on this coordinator.')
    }
    const run = this.requireOwnedRun(runId, await this.#runStore.getRun(runId.trim()))
    const lease = this.#options.worktreePool.get(run.runId)
    if (!lease) {
      throw new ToolValidationError(`No active or retained worktree found for subagent "${runId}".`)
    }
    const diff = await inspectWorktreeDiff(lease, options)
    return {
      runId: run.runId,
      files: diff.files,
      diffStat: diff.diffStat,
      diffText: diff.diffText
    }
  }

  private worktreeReview(record: SubagentRunRecord | null, runId: string) {
    const pool = this.#options.worktreePool
    if (!pool) throw new ToolValidationError('Worktree pool is not configured on this coordinator.')
    const run = this.requireOwnedRun(runId, record)
    if (this.#treeState.semaphore.listActiveRunIds().includes(run.runId)) {
      throw new ToolValidationError('Wait for the worker to finish before reviewing its worktree.')
    }
    return {
      run,
      pool,
      store: this.#runStore,
      now: this.#now,
      releaseLeases: () => this.#treeState.fileLeases.release(run.runId)
    }
  }

  private emitWorktreeDecision(run: SubagentRunRecord, message: string): void {
    emitEventSafe(this.#eventSink, { type: 'run_snapshot', run })
    this.appendAndEmitEvent({
      id: `evt_${randomUUID().slice(0, 12)}`,
      runId: run.runId,
      sessionId: run.sessionId,
      role: run.role,
      kind: 'worktree_updated',
      state: run.state,
      message,
      timestamp: run.updatedAt
    })
  }

  async mergeWorktree(runId: string, request?: MergeWorktreeRequest): Promise<MergeWorktreeResult> {
    const context = this.worktreeReview(await this.#runStore.getRun(runId.trim()), runId)
    const check = this.#options.authorizeTier1Manifests
    const result = await mergeRetainedWorktree({
      ...context,
      request,
      patchTransaction: this.#options.patchTransaction,
      authorization: check
        ? { check, signal: this.#treeState.sessionAbortController.signal }
        : undefined
    })
    this.bumpSettlementRevision()
    await this.#taskGraph.outcome(result.run)
    this.emitWorktreeDecision(
      result.run,
      result.reason ?? `Manually merged ${result.appliedFiles.length} file(s) into main workspace.`
    )
    return result
  }

  async discardWorktree(runId: string, reason?: string): Promise<DiscardWorktreeResult> {
    const context = this.worktreeReview(await this.#runStore.getRun(runId.trim()), runId)
    const result = await discardRetainedWorktree(context, reason)
    this.bumpSettlementRevision()
    await this.#taskGraph.outcome(result.run)
    this.emitWorktreeDecision(result.run, result.run.summary ?? 'Worktree discarded.')
    return result
  }

  drain(reason = 'Subagent coordinator drained on host shutdown.'): Promise<void> {
    return drainWorkerTree(this.#treeState, reason)
  }

  private async launchPreparedWorker(
    item: PreparedLaunchSpec,
    staggerSlot: ForkStaggerSlot,
    launchOptions: {
      readonly background: boolean
      readonly promoteOnMessage: boolean
      readonly detached: boolean
      readonly promoteAfterMs?: number
      readonly parentToolCallId?: string
      readonly parentSignal?: AbortSignal
    }
  ) {
    const createdAt = this.#now()
    const initialWorktree: SubagentWorktreeInfo | undefined =
      item.isolationMode === 'worktree'
        ? {
            state: 'none',
            ownedPaths: item.ownedPaths ? [...item.ownedPaths] : undefined,
            mergePolicy: item.mergeMode
          }
        : undefined

    const initialRecord: SubagentRunRecord = {
      runId: item.runId,
      assignmentId: this.#coordination.assignmentId(item.runId),
      sessionId: this.#options.sessionId,
      parentRunId: this.#options.parentRunId ?? this.#options.getParentRunId?.(),
      parentToolCallId: launchOptions.parentToolCallId,
      role: item.profile.id,
      title: item.spec.title,
      taskNodeId: item.spec.taskNodeId,
      task: item.effectiveTaskText,
      premises: item.spec.premises ? [...item.spec.premises] : undefined,
      state: 'queued',
      contextMode: item.spec.contextMode ?? item.profile.contextMode,
      effectiveContextMode: item.effectiveContextMode,
      forkFallbackReason: item.forkFallbackReason,
      isolationMode: item.isolationMode,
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

    const initialHistorySnapshot = snapshotWorkerHistory(item, item.initialMessages, createdAt)

    await this.#runStore.createRun(initialRecord, initialHistorySnapshot)
    await this.#taskGraph.started(item.spec.taskNodeId, item.runId, true)
    emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: initialRecord })
    this.appendAndEmitEvent({
      id: `evt_${randomUUID().slice(0, 12)}`,
      runId: item.runId,
      sessionId: this.#options.sessionId,
      role: item.profile.id,
      kind: 'spawned',
      state: 'queued',
      message: `Spawned subagent [${item.profile.id}] (${item.runId}).`,
      timestamp: createdAt
    })

    return this.executeWorkerRun({
      ...item,
      ...launchOptions,
      task: item.effectiveTaskText,
      premises: item.spec.premises,
      delegationDepth: this.#currentDepth + 1,
      resumed: false,
      existingRecord: initialRecord,
      staggerSlot
    })
  }

  private async executeWorkerRun(params: WorkerRun) {
    const workerAbortController = new AbortController()
    const timeoutController = new AbortController()
    // Artifact ownership belongs to the host turn, even if a background worker finishes
    // on another branch. A nested worker's immediate parent is itself a subagent.
    const observationRunId =
      this.#options.getParentRunId?.() ??
      (params.delegationDepth === 1 ? params.existingRecord.parentRunId : undefined)
    const steeringQueue: SteeringMessageItem[] = []
    let latestRecord: SubagentRunRecord = structuredClone(params.existingRecord)
    if (params.resumed) {
      this.#taskGraph.invalidate(params.runId)
      // Persist the new ceiling before worktree setup or any worker activity is published.
      const updatedAt = this.#now()
      const queued = await this.#runStore.updateRunProgress(params.runId, {
        assignmentId: this.#coordination.resume(params.runId, params.existingRecord.assignmentId),
        history: params.resumeHistory && {
          ...params.resumeHistory,
          ownedPaths: params.ownedPaths,
          messages: params.initialMessages,
          updatedAt
        },
        state: 'queued',
        approvalMode: params.effectiveApprovalMode,
        sandboxMode: params.effectiveSandboxMode,
        updatedAt
      })
      if (!queued) throw new ToolValidationError(`Unknown subagent runId "${params.runId}".`)
      // A stricter policy may have committed while the delegation hook was awaiting review.
      params = {
        ...params,
        effectiveApprovalMode: attenuateApprovalMode(
          params.effectiveApprovalMode,
          queued.approvalMode
        ),
        effectiveSandboxMode: attenuateSandboxMode(params.effectiveSandboxMode, queued.sandboxMode)
      }
      latestRecord = queued
      await this.#taskGraph.started(queued.taskNodeId, params.runId, this.#coordination.enabled)
      emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: queued })
    }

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
    let isBackground = params.background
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
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    const budgetGuard = new SubagentBudgetGuard({
      config: params.budget,
      onUsage: (usage) => this.#turnBudget.recordUsage(usage),
      onTimeout: () => {
        if (settled) return
        budgetGuard.markTimeLimitReached()
        this.#coordination.mailbox.release(params.runId)
        this.appendAndEmitEvent({
          id: `evt_${randomUUID().slice(0, 12)}`,
          runId: params.runId,
          sessionId: this.#options.sessionId,
          role: params.profile.id,
          kind: 'budget_warning',
          state: latestRecord.state,
          message: 'Active time limit reached; wrapping up with a final report.',
          timestamp: this.#now()
        })
        if (graceTimer === undefined && !timeoutController.signal.aborted) {
          const graceMs = Math.min(60_000, Math.max(50, Math.round(params.budget.timeoutMs * 0.25)))
          graceTimer = setTimeout(() => {
            graceTimer = undefined
            if (!settled && !timeoutController.signal.aborted) {
              timeoutController.abort(
                new Error(
                  `Subagent "${params.profile.id}" active budget timeout (${params.budget.timeoutMs}ms) reached.`
                )
              )
            }
          }, graceMs)
        }
      }
    })

    const existingObservations = this.#treeState.workerObservationsByRunId.get(params.runId)
    const workerObservations = existingObservations ?? new TurnObservations()
    this.#treeState.workerObservationsByRunId.set(params.runId, workerObservations)

    // Only the assigning parent can collect live hints. A review hook must see the
    // entire report before any worker text reaches the parent.
    const controls = this.#options.parentOrchestrationTools
    // A foreground fork reuses the exact cached parent declarations. Adding a
    // worker-only tool would invalidate that prefix. Background forks opt in.
    const updates =
      (params.background || (params.promoteOnMessage && params.effectiveContextMode !== 'fork')) &&
      params.delegationDepth === 1 &&
      !this.#options.onAfterDelegate &&
      params.profile.allowedTools.includes('MessageParent') &&
      controls?.includes('SendAgent') &&
      (controls.includes('WaitAgents') || controls.includes('SpawnAgent'))
        ? this.#coordination.mailbox
        : undefined
    const messageParent =
      updates && this.#coordination.tool(latestRecord, !params.detached && updates.interactive)

    const pendingReply = (signal: AbortSignal) => {
      if (!updates) return
      if (budgetGuard.hasRequestedExternalWrapUp() || budgetGuard.hasReachedTimeLimit()) {
        updates.release(params.runId)
        return
      }
      const reply = updates.reply(params.runId, signal)
      const limit = this.#options.decisionTimeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS
      if (!reply || !this.#coordination.enabled || !(limit > 0) || !Number.isFinite(limit))
        return reply
      // This is wall time. The worker's active budget is paused at this checkpoint.
      const timer = setTimeout(
        () => this.pauseForDecision(params.runId),
        Math.min(limit, 2_147_483_647)
      )
      return reply.finally(() => clearTimeout(timer))
    }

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
          `subagent:${params.profile.id}:${params.runId}`
        )
      : undefined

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
      const nestedParentRegistry = parentRegistry.createAttenuatedChild(params.allowedTools, {
        cwd: childRegistryCwd,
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
      return createSubagentTools(
        nestedCoordinator,
        this.#options.foregroundOnly,
        this.#options.managedDelegation,
        { coordination: false }
      )
    }

    let steeringClosed = false
    const closeSteering = (): void => {
      steeringClosed = true
    }
    const acceptingSteering = (): boolean =>
      !steeringClosed &&
      !workerAbortController.signal.aborted &&
      !timeoutController.signal.aborted &&
      !budgetGuard.hasStartedWrapUp() &&
      !budgetGuard.hasRequestedExternalWrapUp() &&
      !budgetGuard.hasReachedTimeLimit()

    const coordination = this.#coordination.connect({
      record: latestRecord,
      canPost: !!messageParent,
      accepting: acceptingSteering,
      taint: () => workerTaint,
      observe: observeWorkerTaint
    })
    const { settleOutcome, persistOutcome } = createWorkerSettlement(params, {
      options: this.#options,
      runStore: this.#runStore,
      signal: workerAbortController.signal,
      workerObservations,
      observationRunId,
      now: this.#now,
      appendEvent: (event) => this.appendAndEmitEvent(event),
      onSaved: async (record) => {
        latestRecord = record
        await this.#taskGraph.outcome(record)
        // Publish the report and end the wait together to avoid a second wake on cleanup.
        this.bumpSettlementRevision()
        this.#coordination.mailbox.settle(params.runId)
        emitEventSafe(this.#eventSink, { type: 'run_snapshot', run: record })
      }
    })

    const executeCore = async (): Promise<SubagentRunOutcome> => {
      try {
        // Stagger fork followers behind worker 0's first settled step (or timeout).
        await params.staggerSlot.waitBeforeStart(workerAbortController.signal, {
          onWaitStart: () => {
            this.appendAndEmitEvent({
              id: `evt_${randomUUID().slice(0, 12)}`,
              runId: params.runId,
              sessionId: this.#options.sessionId,
              role: params.profile.id,
              kind: 'progress',
              state: latestRecord.state,
              message: 'Waiting for shared cache warmup',
              payload: { phase: 'stagger_wait' },
              timestamp: this.#now()
            })
          }
        })
        workerAbortController.signal.throwIfAborted()

        // A resume bypasses the steering queue. Expose only the original send, before hooks.
        if (params.resumeMessage !== undefined) {
          this.appendAndEmitEvent({
            id: `evt_${randomUUID().slice(0, 12)}`,
            runId: params.runId,
            sessionId: this.#options.sessionId,
            role: params.profile.id,
            kind: 'message_sent',
            message: redactSecrets(params.resumeMessage).text.slice(0, 4_096),
            ...(latestRecord.assignmentId && {
              payload: {
                source: params.resumeSource ?? 'parent',
                intent: 'resume',
                assignmentId: latestRecord.assignmentId
              }
            }),
            timestamp: this.#now()
          })
        }

        const outcome = await executeWorker(params, {
          options: this.#options,
          fileLeases: this.#treeState.fileLeases,
          buildNestedTools,
          settleOutcome,
          dispatch: {
            messageParent,
            observationRunId,
            getWorkerTaint: () => workerTaint,
            observeWorkerTaint
          },
          runtime: {
            budgetGuard,
            cacheRetention: this.#cacheRetention,
            workerObservations,
            onSteeringClosed: closeSteering,
            runStore: this.#runStore,
            eventSink: this.#eventSink,
            signal: workerAbortController.signal,
            timeoutController,
            steeringQueue,
            pendingReply,
            coordination,
            telemetry: workerTelemetry,
            textGeneration: this.#textGeneration,
            onRecordUpdated: (record) => {
              latestRecord = record
            },
            now: this.#now
          }
        })

        this.#turnBudget.recordSettlement(outcome.state)
        return outcome
      } catch (error) {
        closeSteering()
        const isAborted = workerAbortController.signal.aborted
        const errMessage = error instanceof Error ? error.message : 'Subagent failed unexpectedly.'
        const finalState: SubagentRunState = isAborted ? 'aborted' : 'failed'
        this.#turnBudget.recordSettlement(finalState)
        const fallbackOutcome: SubagentRunOutcome = {
          runId: params.runId,
          role: params.profile.id,
          state: finalState,
          worktree:
            latestRecord.worktree?.state === 'active'
              ? { ...latestRecord.worktree, state: 'discarded', worktreePath: undefined }
              : undefined,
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
        return await persistOutcome(fallbackOutcome)
      } finally {
        settled = true
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer)
          graceTimer = undefined
        }
        params.staggerSlot.markFirstStepSettled()
        budgetGuard.dispose()
        detachParentAbort()
        this.#treeState.sessionAbortController.signal.removeEventListener('abort', onSessionAbort)
        this.#coordination.disconnect(params.runId)
        this.#treeState.liveHandles.delete(params.runId)
        this.#treeState.semaphore.release(params.runId)
        // A failed settlement write may never publish a terminal snapshot.
        this.bumpSettlementRevision()
        this.#coordination.mailbox.settle(params.runId)
      }
    }

    const trackBackground = (): void => {
      if (params.delegationDepth === 1 && !params.detached) {
        this.#coordination.mailbox.track(params.runId)
      }
    }
    const promise = executeCore()

    const handle: LiveSubagentHandle = {
      runId: params.runId,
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
      get acceptingSteering() {
        return acceptingSteering()
      },
      enqueueSteering: (entry) => {
        if (!acceptingSteering()) {
          throw new ToolValidationError(
            `Subagent "${params.runId}" finished before delivery. Use WaitAgents, then retry SendAgent.`
          )
        }
        steeringQueue.push(entry)
      },
      requestWrapUp: (reason) => {
        budgetGuard.requestExternalWrapUp(reason)
        this.#coordination.mailbox.release(params.runId)
      },
      promoteToBackground: () => {
        if (this.#options.foregroundOnly || settled || isBackground) return false
        isBackground = true
        promoted = true
        trackBackground()
        detachParentAbort()
        promotionDeferred.resolve()
        this.appendAndEmitEvent({
          id: `evt_${randomUUID().slice(0, 12)}`,
          runId: params.runId,
          sessionId: this.#options.sessionId,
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

    if (isBackground) trackBackground()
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
            role: rec.role,
            taskNodeId: rec.taskNodeId,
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
    signal: AbortSignal | undefined,
    interruptOnMessage = false
  ): Promise<SubagentRunOutcome | undefined> {
    if (timeoutMs === undefined && !signal && !interruptOnMessage) {
      return handle.promise
    }
    signal?.throwIfAborted()
    const timerController = new AbortController()
    const cancelled = Promise.withResolvers<undefined>()
    const onAbort = (): void => cancelled.resolve(undefined)
    signal?.addEventListener('abort', onAbort, { once: true })
    const unsubscribe = interruptOnMessage
      ? this.watchParentInput(new Set([handle.runId]), onAbort)
      : undefined

    try {
      const racers: Array<Promise<SubagentRunOutcome | undefined>> = [
        handle.promise,
        cancelled.promise
      ]
      if (timeoutMs !== undefined && timeoutMs > 0) {
        racers.push(this.#delay(timeoutMs, timerController.signal).then(() => undefined))
      }
      const winner = await Promise.race(racers)
      signal?.throwIfAborted()
      return winner
    } finally {
      unsubscribe?.()
      signal?.removeEventListener('abort', onAbort)
      if (!timerController.signal.aborted) {
        timerController.abort(new Error('Handle wait complete'))
      }
    }
  }

  private outcomeToSpawnEntry(outcome: SubagentRunOutcome): SubagentSpawnEntryResult {
    return {
      runId: outcome.runId,
      role: outcome.role,
      taskNodeId: outcome.taskNodeId,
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
    publishActivity(this.#runStore, this.#eventSink, event)
  }
}

export { buildSettledForkPrefix } from './planning/fork-context'
export { SubagentCoordinator }
