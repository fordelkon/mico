import type { ChatProviderMessage, ChatProviderTool, ThinkingSelection } from '@mico/ai-providers'
import type {
  ApprovalMode,
  SandboxMode,
  SubagentContextMode,
  SubagentForkFallbackReason,
  SubagentIsolationMode,
  SubagentMergeMode,
  SubagentOutputFormat,
  SubagentPremise,
  SubagentProfile,
  SubagentRunRecord,
  SubagentWorktreeInfo
} from '@mico/protocol'
import type { SubagentWorkerHistorySnapshot } from '../../../ports/subagent-run-store'
import { composeRegistryInterceptors, type ToolRegistry } from '../../../tools/core/registry'
import { createFileLeaseInterceptor, type FileLeaseRegistry } from '../../isolation/file-leases'
import { createBulkheadGuardInterceptor } from '../../isolation/worktree-pool'
import type { ForkStaggerSlot } from '../planning/fork-stagger'
import { extractRequiredMemoryPremises } from '../policies/premise-guard'
import type { SubagentBudgetConfig, SubagentCoordinatorOptions, SubagentRunOutcome } from '../types'
import { type ChildDispatchOptions, createParallelChildDispatcher } from './child-dispatch'
import { runUnifiedSubagent, type SubagentRunnerInput } from './runner'
import { runWritableSubagent } from './worktree-runner'

interface WorkerRun {
  readonly runId: string
  readonly profile: SubagentProfile
  readonly task: string
  readonly promptText: string
  readonly premises?: readonly SubagentPremise[]
  readonly delegationDepth: number
  readonly resumed: boolean
  readonly resumeMessage?: string
  readonly resumeHistory?: SubagentWorkerHistorySnapshot
  readonly resumeSource?: 'user' | 'parent'
  readonly allowedTools: readonly string[]
  readonly childCanDelegate: boolean
  readonly isolationMode: SubagentIsolationMode
  readonly allowOverlappingWorktree?: boolean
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
  readonly background: boolean
  readonly promoteOnMessage?: boolean
  readonly detached: boolean
  readonly promoteAfterMs?: number
  readonly parentToolCallId?: string
  readonly parentSignal?: AbortSignal
}

interface WorkerExecution {
  options: SubagentCoordinatorOptions
  fileLeases: FileLeaseRegistry
  dispatch: Pick<
    ChildDispatchOptions,
    'getWorkerTaint' | 'observeWorkerTaint' | 'messageParent' | 'observationRunId'
  >
  runtime: Pick<
    SubagentRunnerInput,
    | 'budgetGuard'
    | 'cacheRetention'
    | 'workerObservations'
    | 'onSteeringClosed'
    | 'runStore'
    | 'eventSink'
    | 'signal'
    | 'timeoutController'
    | 'steeringQueue'
    | 'pendingReply'
    | 'coordination'
    | 'telemetry'
    | 'textGeneration'
    | 'onRecordUpdated'
    | 'now'
  >
  buildNestedTools: (
    cwd: string | undefined,
    registry: ToolRegistry
  ) => ChildDispatchOptions['nestedDelegationTools']
  settleOutcome: (outcome: SubagentRunOutcome) => Promise<SubagentRunOutcome>
}

type Environment = Pick<ChildDispatchOptions, 'cwd' | 'extraInterceptors' | 'toolOverrides'> & {
  deniedReadPaths?: readonly string[]
  worktreeInfo?: SubagentWorktreeInfo
}

/** Only workspace acquisition and delivery vary. Every worker runs with the same tool and model bindings. */
async function executeWorker(
  params: WorkerRun,
  execution: WorkerExecution
): Promise<SubagentRunOutcome> {
  const { options, fileLeases, runtime, settleOutcome } = execution
  const { runId, profile, allowedTools, ownedPaths, delegationDepth, verifyCommand } = params
  const { budgetGuard, workerObservations } = runtime
  const identity = { runId, profile, delegationDepth, workerObservations }
  const mainCwd = options.parentRegistry.cwd

  function run({
    cwd,
    extraInterceptors,
    toolOverrides,
    deniedReadPaths,
    worktreeInfo
  }: Environment) {
    const parentRegistry = worktreeInfo
      ? options.parentRegistry.withAdditionalDeniedReadPaths(deniedReadPaths)
      : options.parentRegistry
    const createRegistry = options.createChildRegistry
    const childDispatcher = createParallelChildDispatcher({
      ...identity,
      ...execution.dispatch,
      parentToolCallId: params.parentToolCallId,
      parentRegistry,
      createChildRegistry:
        worktreeInfo && createRegistry
          ? (request) => createRegistry(request).withAdditionalDeniedReadPaths(deniedReadPaths)
          : createRegistry,
      allowedTools,
      approvalMode: params.effectiveApprovalMode,
      sandboxMode: params.effectiveSandboxMode,
      cwd,
      extraInterceptors,
      toolOverrides,
      nestedDelegationTools: execution.buildNestedTools(cwd, parentRegistry),
      dontAsk: options.dontAsk,
      parentObservations: options.parentObservations,
      createChildRunCodeTool: options.createChildRunCodeTool,
      mcpToolCatalog: options.mcpToolCatalog,
      resolveMcpToolAnnotations: options.resolveMcpToolAnnotations,
      pauseBudgetClock: () => budgetGuard.pauseClock(),
      toolAdmissionBlock: () => budgetGuard.toolAdmissionBlock(),
      getRemainingToolCalls: () => budgetGuard.getRemainingToolCalls(),
      onToolCallsExecuted: (count) => budgetGuard.recordToolCalls(count)
    })
    return runUnifiedSubagent({
      ...runtime,
      ...identity,
      sessionId: options.sessionId,
      resumed: params.resumed,
      outputFormat: params.outputFormat,
      outputValidator: options.outputValidator,
      requiredMemoryPremises: extractRequiredMemoryPremises(params.task, params.premises),
      effectiveContextMode: params.effectiveContextMode,
      forkFallbackReason: params.forkFallbackReason,
      forkPrefix: params.forkPrefix,
      forkPrefixTokens: params.forkPrefixTokens,
      forkTools: params.forkTools,
      forkSessionId: params.forkSessionId,
      forkInputBudgetTokens: params.forkInputBudgetTokens,
      ownedPaths,
      verifyCommand,
      initialMessages: params.initialMessages,
      priorUsage: params.priorUsage,
      priorStepsUsed: params.priorStepsUsed,
      budget: params.budget,
      provider: params.workerProvider,
      thinkingEffort: params.workerThinkingEffort,
      sharedPrefixKey: `${options.sessionId}:subagent:${profile.id}`,
      childDispatcher,
      holdOutputForReview: Boolean(options.onAfterDelegate),
      maxAttempts: options.maxAttempts,
      retryDelayMs: options.retryDelayMs,
      worktreeInfo,
      onFirstStepSettled: () => params.staggerSlot.markFirstStepSettled()
    })
  }

  if (params.isolationMode === 'worktree') {
    if (!options.worktreePool) {
      throw new Error(
        `Writable subagent role "${profile.id}" requires worktreePool for isolated worktree execution.`
      )
    }
    return runWritableSubagent({
      runId,
      profile,
      sessionId: options.sessionId,
      mainCwd,
      allowedTools,
      ownedPaths,
      allowOverlappingWorktree: params.allowOverlappingWorktree,
      mergeMode: params.mergeMode,
      verifyCommand,
      worktreePool: options.worktreePool,
      fileLeases,
      worktreeBash: {
        ...options.worktreeBash,
        sandboxMode: params.effectiveSandboxMode,
        deniedReadPaths: [
          ...(options.parentRegistry.deniedReadPaths ?? []),
          ...(options.worktreeBash?.deniedReadPaths ?? [])
        ]
      },
      patchOptions: options.patchTransaction,
      authorizeTier1Manifests: options.authorizeTier1Manifests,
      runStore: runtime.runStore,
      eventSink: runtime.eventSink,
      signal: runtime.signal,
      onRecordUpdated: runtime.onRecordUpdated,
      now: runtime.now,
      settleOutcome,
      runInsideWorktree: ({ worktreeLease, worktreeInfo, writableInterceptors, toolOverrides }) =>
        run({
          cwd: worktreeLease.worktreePath,
          deniedReadPaths: worktreeLease.deniedReadPaths,
          extraInterceptors: writableInterceptors,
          toolOverrides,
          worktreeInfo
        })
    })
  }

  if (params.isolationMode === 'shared-readonly') return settleOutcome(await run({}))

  if (ownedPaths?.length) fileLeases.acquire(runId, ownedPaths)
  try {
    const extraInterceptors = composeRegistryInterceptors(
      ownedPaths?.length ? createFileLeaseInterceptor(fileLeases, runId, mainCwd) : undefined,
      createBulkheadGuardInterceptor()
    )
    return await settleOutcome(await run({ cwd: mainCwd, extraInterceptors }))
  } finally {
    if (ownedPaths?.length) fileLeases.release(runId)
  }
}

export { executeWorker, type WorkerRun }
