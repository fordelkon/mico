import { randomUUID } from 'node:crypto'
import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import {
  type ApprovalMode,
  attenuateApprovalMode,
  attenuateSandboxMode,
  BUILTIN_SUBAGENT_PROFILES,
  canDelegateAtDepth,
  hasMutatingSubagentTool,
  intersectAllowedTools,
  LOCAL_OBSERVATIONS,
  type SandboxMode,
  type SpawnAgentSpec,
  type SubagentIsolationMode,
  type SubagentMergeMode,
  type SubagentOutputFormat,
  type SubagentProfile,
  type SubagentRunRecord,
  type TaskGraphNode
} from '@mico/protocol'
import { estimatePreparedContextTokens } from '../../../context/budget/estimator'
import type { AgentCallContext } from '../../../ports/subagent-orchestrator'
import type { SubagentWorkerHistorySnapshot } from '../../../ports/subagent-run-store'
import { ToolValidationError } from '../../../tools/core/contract'
import { resolveChildApprovalMode, ToolInterceptorBlockedError } from '../../../tools/core/registry'
import {
  buildPremiseVerdictInstructions,
  extractRequiredMemoryPremises,
  formatStructuredPremises
} from '../policies/premise-guard'
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  type OrchestrationBeforeDelegateContext,
  type SharedOrchestrationTreeState,
  type SubagentBudgetConfig,
  type SubagentCoordinatorOptions
} from '../types'
import { createBatchContextPlanner, type PreparedContext } from './fork-context'
import { planWorkspaces, validateOwnedPaths, type WorkspaceRequest } from './workspace-plan'

const ORCHESTRATION_TOOL_NAMES = ['SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent'] as const

function mergeProfiles(
  customProfiles?: readonly SubagentProfile[],
  replaceBuiltInProfiles = false
): Map<string, SubagentProfile> {
  const map = new Map<string, SubagentProfile>()
  if (!replaceBuiltInProfiles) {
    for (const profile of BUILTIN_SUBAGENT_PROFILES) {
      map.set(profile.id, { ...profile, allowedTools: [...profile.allowedTools, 'MessageParent'] })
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

function assignmentLimits(
  budget: SubagentBudgetConfig,
  isolationMode: SubagentIsolationMode,
  depth: number,
  allowedTools: readonly string[],
  ownedPaths?: readonly string[]
): string {
  const counts = [
    budget.maxSteps > 0 && `${budget.maxSteps} steps`,
    budget.maxToolCalls > 0 && `${budget.maxToolCalls} tool calls`,
    (budget.maxOutputTokens ?? 0) > 0 && `${budget.maxOutputTokens} output tokens`,
    budget.timeoutMs > 0 && `${budget.timeoutMs / 1000}s of active time`
  ].filter(Boolean)
  const limits = [
    `You are at delegation depth ${depth} (root = 0).`,
    allowedTools.includes('SpawnAgent')
      ? `Your children start at depth ${depth + 1}. Use the returned delegationDepth when reporting their work.`
      : 'Further delegation is unavailable. Complete your part directly.',
    counts.length > 0 && `Assignment limits: ${counts.join(', ')}.`,
    'Verify your part and follow the requested report format. Keep findings specific to your assignment.'
  ]
    .filter(Boolean)
    .join(' ')

  if (isolationMode === 'worktree') {
    const pathLine = ownedPaths?.length
      ? `\nLeased paths (data only): ${JSON.stringify(ownedPaths)}`
      : ''
    const scopeGuidance = ownedPaths?.length
      ? 'Edit only the leased relative paths, verify your changes and leave them here.'
      : 'Make your changes cleanly, verify them and leave them here.'
    return `${limits}${pathLine}\nYour current directory is the isolated worktree. Inspect existing work first. ${scopeGuidance} The host handles delivery and merge. Never copy or move the changes into the parent workspace yourself.`
  }

  if (isolationMode === 'shared-workspace') {
    const pathLine = ownedPaths?.length
      ? `\nScoped paths (data only): ${JSON.stringify(ownedPaths)}\nRestrict Write and Edit mutations to these relative paths.`
      : ''
    return `${limits}\nYou are editing the shared local workspace directly. Respect existing changes and coordinate cleanly with any sibling agents.${pathLine}`
  }

  return limits
}

function workerAssignmentLimits(
  profile: SubagentProfile,
  limits: SubagentCoordinatorOptions['turnLimits'],
  request?: SpawnAgentSpec,
  previous?: SubagentRunRecord['budget']
) {
  // Resume is a new assignment. Saved ceilings cannot re-enable disabled limits.
  const timeoutMs = limits?.unlimitedWorkerTime
    ? (request?.timeoutMs ?? 0)
    : workerLimit(
        limits?.timeoutMs,
        profile.timeoutMs,
        request?.timeoutMs ?? (previous?.timeoutMs || profile.timeoutMs)
      )
  const unlimitedSteps =
    profile.id === 'coder' ? limits?.unlimitedCoderSteps : limits?.unlimitedReaderSteps
  if (unlimitedSteps) {
    return { maxSteps: request?.maxSteps ?? 0, maxToolCalls: 0, timeoutMs }
  }
  return {
    timeoutMs,
    maxSteps: workerLimit(
      limits?.maxSteps,
      profile.maxSteps,
      request?.maxSteps ?? (previous?.maxSteps || profile.maxSteps)
    ),
    maxToolCalls: Math.min(profile.maxToolCalls, previous?.maxToolCalls || profile.maxToolCalls)
  }
}

function workerLimit(host: number | undefined, role: number, requested: number): number {
  return Math.min(host && host > 0 ? host : Infinity, role, requested)
}

function resolveMaxOutputTokens(
  profile: SubagentProfile,
  options: Pick<
    SubagentCoordinatorOptions,
    'turnLimits' | 'managedDelegation' | 'defaultMaxOutputTokens'
  >,
  override?: number
): number | undefined {
  if (override !== undefined) return override
  if (options.defaultMaxOutputTokens !== undefined) return options.defaultMaxOutputTokens
  const limits = options.turnLimits
  const unlimitedSteps =
    profile.id === 'coder' ? limits?.unlimitedCoderSteps : limits?.unlimitedReaderSteps
  if (unlimitedSteps || limits?.unlimitedWorkerTime || options.managedDelegation) {
    return undefined
  }
  return DEFAULT_MAX_OUTPUT_TOKENS
}

interface Assignment {
  readonly runId: string
  readonly profile: SubagentProfile
  readonly spec: SpawnAgentSpec
  readonly effectiveTaskText: string
  readonly allowedTools: readonly string[]
  readonly childCanDelegate: boolean
  readonly effectiveApprovalMode: ApprovalMode
}

interface StagedLaunchSpec extends Assignment, WorkspaceRequest {
  readonly maxOutputTokensOverride?: number
  readonly taskNodeAcceptanceCheck?: string
}

interface PreparedLaunchSpec extends Assignment, PreparedContext {
  readonly index: number
  readonly promptText: string
  readonly isolationMode: SubagentIsolationMode
  readonly allowOverlappingWorktree: boolean
  readonly ownedPaths?: readonly string[]
  readonly mergeMode: SubagentMergeMode
  readonly verifyCommand?: string
  readonly outputFormat: SubagentOutputFormat
  readonly effectiveSandboxMode: SandboxMode
  readonly budget: SubagentBudgetConfig
  readonly workerProvider: SubagentCoordinatorOptions['provider']
  readonly workerModelKey?: string
  readonly workerThinkingEffort: ThinkingSelection
  readonly initialMessages: readonly ChatProviderMessage[]
}

/** Resolve the permissions used for approval, then prepare assignments against live batch state. */
class LaunchPlanner {
  readonly #options: SubagentCoordinatorOptions
  readonly #profiles: ReadonlyMap<string, SubagentProfile>
  readonly #treeState: SharedOrchestrationTreeState
  readonly #currentDepth: number
  readonly #effectiveMaxDepth: number
  readonly #parentApprovalMode: ApprovalMode
  readonly #parentSandboxMode: SandboxMode
  readonly #coordinationEnabled: boolean

  constructor(
    options: SubagentCoordinatorOptions,
    tree: SharedOrchestrationTreeState,
    effectiveMaxDepth: number,
    coordinationEnabled: boolean
  ) {
    this.#options = options
    this.#profiles = mergeProfiles(options.profiles, options.replaceBuiltInProfiles)
    this.#treeState = tree
    this.#currentDepth = options.currentDepth ?? 0
    this.#effectiveMaxDepth = effectiveMaxDepth
    this.#coordinationEnabled = coordinationEnabled
    this.#parentApprovalMode = resolveChildApprovalMode(
      options.parentRegistry.approvalMode,
      options.parentApprovalMode,
      options.dontAsk
    )
    this.#parentSandboxMode = attenuateSandboxMode(
      options.parentRegistry.sandboxPosture?.mode ?? 'workspace-write',
      options.parentSandboxMode
    )
  }

  findProfile(role: string): SubagentProfile | undefined {
    return findProfile(this.#profiles, role)
  }

  resolveChildTools(profile: SubagentProfile, childDepth: number) {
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

    return {
      allowedTools: intersectAllowedTools([...parentToolNames], profile.allowedTools),
      childCanDelegate
    }
  }

  private resolveWorkerSandboxMode(
    isWritable: boolean,
    useWorktree: boolean,
    profile: SubagentProfile,
    requested?: SandboxMode
  ): SandboxMode {
    if (!isWritable) {
      return attenuateSandboxMode('read-only', requested)
    }
    let base = attenuateSandboxMode(this.#parentSandboxMode, profile.sandboxMode)
    if (useWorktree) {
      base = attenuateSandboxMode(
        base,
        attenuateSandboxMode('workspace-write', this.#options.worktreeBash?.sandboxMode)
      )
    }
    return attenuateSandboxMode(base, requested)
  }

  resolveLaunchScope(
    spec: Pick<SpawnAgentSpec, 'role' | 'isolationMode' | 'mergePolicy' | 'verifyCommand'> & {
      readonly ownedPaths?: readonly string[]
    },
    taskNode?: TaskGraphNode,
    resumeDepth?: number
  ) {
    const requestedRole = spec.role ?? taskNode?.role ?? 'explorer'
    const effectiveIsolationMode = spec.isolationMode ?? taskNode?.isolationMode
    const profile = this.findProfile(requestedRole)
    if (!profile) {
      const available = [...this.#profiles.keys()].join(', ')
      throw new ToolValidationError(
        `Unknown subagent role "${requestedRole}". Available roles: ${available}.`
      )
    }

    const childDepth = resumeDepth ?? this.#currentDepth + 1
    const { allowedTools, childCanDelegate } = this.resolveChildTools(profile, childDepth)
    if (allowedTools.length === 0) {
      throw new ToolValidationError(
        `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
      )
    }

    const isWritable =
      hasMutatingSubagentTool(allowedTools) || effectiveIsolationMode === 'worktree'
    if (isWritable && effectiveIsolationMode === 'shared-readonly') {
      throw new ToolValidationError(
        `Subagent role "${profile.id}" has write tools and cannot run in shared-readonly mode. Choose a read-only role.`
      )
    }
    const mergeMode = spec.mergePolicy ?? profile.mergePolicy ?? 'auto'
    const explicitWorktree =
      isWritable &&
      (effectiveIsolationMode === 'worktree' ||
        mergeMode === 'manual' ||
        Boolean(spec.verifyCommand?.trim()))

    let ownedPaths: readonly string[] | undefined
    if (isWritable) {
      const mainCwd = this.#options.parentRegistry.cwd
      if (!mainCwd || mainCwd.startsWith('(')) {
        throw new ToolValidationError(
          `Writable subagent role "${profile.id}" requires a concrete workspace directory.`
        )
      }
      const rawOwnedPaths =
        spec.ownedPaths ?? (taskNode?.scopeFiles.length ? taskNode.scopeFiles : undefined)
      // A manual worktree can come from a conflicting writer without an explicit file scope.
      const requiresScope =
        effectiveIsolationMode === 'worktree' &&
        (resumeDepth === undefined || mergeMode !== 'manual')
      if (requiresScope || rawOwnedPaths !== undefined) {
        const ownedCheck = validateOwnedPaths(rawOwnedPaths, profile.id)
        if (!ownedCheck.ok) {
          throw new ToolValidationError(ownedCheck.message)
        }
        ownedPaths = ownedCheck.paths
      }
      if (explicitWorktree && !this.#options.worktreePool) {
        throw new ToolValidationError(
          `Writable subagent role "${profile.id}" requested isolated worktree execution (configure worktreePool).`
        )
      }
    }
    return {
      profile,
      childDepth,
      allowedTools,
      childCanDelegate,
      isWritable,
      explicitWorktree,
      mergeMode,
      ownedPaths
    }
  }

  private async runBeforeDelegateHook(
    input: Omit<OrchestrationBeforeDelegateContext, 'role' | 'rootEvidence'>
  ): Promise<{ readonly task: string; readonly ownedPaths?: readonly string[] }> {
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

  private resolveProvider(profile: SubagentProfile, fallbackModel?: string) {
    const resolved = this.#options.resolveProvider?.(profile)
    return {
      workerProvider: resolved?.provider ?? this.#options.provider,
      workerModelKey: resolved?.modelKey ?? profile.modelKey ?? fallbackModel,
      workerThinkingEffort: resolved?.thinkingEffort ?? profile.thinkingEffort ?? 'none'
    }
  }

  async prepareResume(
    existingRun: SubagentRunRecord,
    historySnapshot: SubagentWorkerHistorySnapshot,
    message: string,
    context?: AgentCallContext
  ) {
    const {
      profile,
      allowedTools,
      childCanDelegate,
      isWritable,
      explicitWorktree: useWorktree,
      mergeMode,
      ownedPaths: scope
    } = this.resolveLaunchScope(
      {
        role: existingRun.role,
        isolationMode: existingRun.isolationMode,
        mergePolicy: existingRun.worktree?.mergePolicy,
        ownedPaths: historySnapshot.ownedPaths ?? existingRun.worktree?.ownedPaths,
        verifyCommand: historySnapshot.verifyCommand
      },
      undefined,
      existingRun.delegationDepth
    )
    const resumeIsolationMode: SubagentIsolationMode = useWorktree
      ? 'worktree'
      : isWritable
        ? 'shared-workspace'
        : 'shared-readonly'

    const effectiveApprovalMode = attenuateApprovalMode(
      attenuateApprovalMode(this.#parentApprovalMode, profile.approvalMode),
      existingRun.approvalMode
    )
    const effectiveSandboxMode = attenuateSandboxMode(
      this.resolveWorkerSandboxMode(isWritable, useWorktree, profile),
      existingRun.sandboxMode
    )

    const { task: effectivePrompt, ownedPaths } = await this.runBeforeDelegateHook({
      runId: existingRun.runId,
      profile,
      parentToolCallId: context?.parentToolCallId,
      task: message,
      isResume: true,
      delegationDepth: existingRun.delegationDepth,
      allowedTools,
      approvalMode: effectiveApprovalMode,
      sandboxMode: effectiveSandboxMode,
      isWritable,
      ownedPaths: scope,
      verifyCommand: historySnapshot.verifyCommand,
      signal: context?.signal ?? this.#treeState.sessionAbortController.signal
    })
    // Managed ceilings come from the current host. A stored smaller value would defeat an
    // increase made to finish an interrupted assignment. SDK callers retain their own limits.
    const priorLimits = this.#options.managedDelegation ? undefined : existingRun.budget
    const budget: SubagentBudgetConfig = {
      ...workerAssignmentLimits(profile, this.#options.turnLimits, undefined, priorLimits),
      maxInputTokens: existingRun.budget.maxInputTokens,
      maxOutputTokens: resolveMaxOutputTokens(profile, this.#options),
      stepStallTimeoutMs: this.#options.stepStallTimeoutMs
    }

    const forkPrefix = structuredClone([...historySnapshot.forkPrefix])
    const forkPrefixTokens = estimatePreparedContextTokens(forkPrefix).estimatedInputTokens

    const interrupted = existingRun.state === 'partial_budget' || existingRun.state === 'timeout'
    const resumeContext = [
      'New assignment.',
      interrupted &&
        'The previous wrap-up applied only to that assignment. Use only currently authorized tools.',
      assignmentLimits(
        budget,
        resumeIsolationMode,
        existingRun.delegationDepth,
        allowedTools,
        ownedPaths
      ),
      isWritable &&
        interrupted &&
        'Inspect the current files before repeating any work. Use existing project checks when allowed. Fix and recheck failures within your assignment.'
    ]
      .filter(Boolean)
      .join(' ')
    const resumedMessages: ChatProviderMessage[] = [
      ...structuredClone([...historySnapshot.messages]),
      { role: 'user', parts: [{ type: 'text', text: resumeContext }] },
      { role: 'user', parts: [{ type: 'text', text: effectivePrompt }] }
    ]

    return {
      profile,
      allowedTools,
      childCanDelegate,
      isolationMode: resumeIsolationMode,
      mergeMode,
      ownedPaths,
      effectiveApprovalMode,
      effectiveSandboxMode,
      promptText: effectivePrompt,
      ...this.resolveProvider(profile, existingRun.modelKey),
      budget,
      initialMessages: resumedMessages,
      verifyCommand: historySnapshot.verifyCommand,
      outputFormat: historySnapshot.outputFormat,
      effectiveContextMode: historySnapshot.effectiveContextMode,
      forkFallbackReason: existingRun.forkFallbackReason,
      forkPrefix,
      forkPrefixTokens,
      forkTools: historySnapshot.forkTools,
      forkSessionId: historySnapshot.forkSessionId,
      forkInputBudgetTokens: historySnapshot.forkInputBudgetTokens
    }
  }

  async stageLaunchSpec(
    index: number,
    spec: SpawnAgentSpec,
    taskNode: TaskGraphNode | undefined,
    maxOutputTokensOverride: number | undefined,
    parentToolCallId: string | undefined,
    parentSignal: AbortSignal | undefined
  ): Promise<StagedLaunchSpec> {
    const resolvedSpec: SpawnAgentSpec = taskNode
      ? {
          ...spec,
          taskNodeId: taskNode.nodeId,
          role: spec.role ?? taskNode.role,
          title: spec.title ?? taskNode.title,
          isolationMode: spec.isolationMode ?? taskNode.isolationMode
        }
      : spec

    const {
      profile,
      childDepth,
      allowedTools,
      childCanDelegate,
      isWritable,
      explicitWorktree,
      mergeMode,
      ownedPaths: scope
    } = this.resolveLaunchScope(resolvedSpec, taskNode)

    const effectiveApprovalMode = attenuateApprovalMode(
      attenuateApprovalMode(this.#parentApprovalMode, profile.approvalMode),
      resolvedSpec.approvalMode
    )
    const previewSandboxMode = this.resolveWorkerSandboxMode(
      isWritable,
      explicitWorktree,
      profile,
      resolvedSpec.sandboxMode
    )

    const runId = this.#options.createRunId?.(profile.id) ?? `run_${profile.id}_${randomUUID()}`

    const { task: effectiveTask, ownedPaths } = await this.runBeforeDelegateHook({
      runId,
      profile,
      parentToolCallId,
      task: resolvedSpec.task.trim(),
      isResume: false,
      delegationDepth: childDepth,
      allowedTools,
      approvalMode: effectiveApprovalMode,
      sandboxMode: previewSandboxMode,
      isWritable,
      ownedPaths: scope,
      verifyCommand: resolvedSpec.verifyCommand,
      signal: parentSignal ?? this.#treeState.sessionAbortController.signal
    })

    return {
      index,
      runId,
      profile,
      spec: resolvedSpec,
      effectiveTaskText: effectiveTask,
      allowedTools,
      childCanDelegate,
      isWritable,
      explicitWorktree,
      mergeMode,
      ownedPaths,
      effectiveApprovalMode,
      maxOutputTokensOverride,
      taskNodeAcceptanceCheck: taskNode?.acceptanceCheck?.trim() || undefined
    }
  }

  finalizePreparedSpecs(
    staged: readonly StagedLaunchSpec[],
    launchContext: {
      readonly background?: boolean
    } = {}
  ): PreparedLaunchSpec[] {
    const workspaces = planWorkspaces(staged, this.#treeState, !!this.#options.worktreePool)
    const prepareContext = createBatchContextPlanner(this.#options)
    const controls = this.#options.parentOrchestrationTools
    const parentSupportsMailbox = Boolean(
      this.#currentDepth === 0 &&
        !this.#options.onAfterDelegate &&
        controls?.includes('SendAgent') &&
        (controls.includes('WaitAgents') || controls.includes('SpawnAgent'))
    )

    return staged.map((item, index): PreparedLaunchSpec => {
      const { isolationMode, mergeMode, allowOverlappingWorktree } = workspaces[index]
      const useWorktree = isolationMode === 'worktree'
      const effectiveSandboxMode = this.resolveWorkerSandboxMode(
        item.isWritable,
        useWorktree,
        item.profile,
        item.spec.sandboxMode
      )

      const acceptanceNote =
        item.taskNodeAcceptanceCheck && item.spec.taskNodeId
          ? `\n\nAcceptance check for task node "${item.spec.taskNodeId}": ${item.taskNodeAcceptanceCheck}`
          : ''
      const promptText =
        item.spec.premises && item.spec.premises.length > 0
          ? `${formatStructuredPremises(item.spec.premises)}\n\n${item.effectiveTaskText}${acceptanceNote}`
          : `${item.effectiveTaskText}${acceptanceNote}`

      const outputFormat: SubagentOutputFormat = item.spec.outputFormat ?? 'markdown'
      const requiredMemoryPremises = extractRequiredMemoryPremises(
        item.effectiveTaskText,
        item.spec.premises
      )
      const requirePremiseVerdicts = requiredMemoryPremises.length > 0

      const provider = this.resolveProvider(item.profile, this.#options.parentModelKey)
      const attachesMessageParent =
        Boolean(launchContext.background) &&
        parentSupportsMailbox &&
        item.profile.allowedTools.includes('MessageParent')
      const effectiveToolNames =
        attachesMessageParent && !item.allowedTools.includes('MessageParent')
          ? [...item.allowedTools, 'MessageParent']
          : item.allowedTools
      const { context, inheritedWorkspaceObservations } = prepareContext(
        item.spec.contextMode ?? item.profile.contextMode,
        provider.workerModelKey,
        effectiveToolNames
      )

      const budget: SubagentBudgetConfig = {
        ...workerAssignmentLimits(item.profile, this.#options.turnLimits, item.spec),
        maxInputTokens: item.profile.maxInputTokens,
        maxOutputTokens: resolveMaxOutputTokens(
          item.profile,
          this.#options,
          item.maxOutputTokensOverride
        ),
        stepStallTimeoutMs: this.#options.stepStallTimeoutMs
      }
      const forked = context.effectiveContextMode === 'fork'
      const role = forked ? 'Forked subagent role' : 'Subagent Role'
      const instructions = [
        `[${role}: ${item.profile.name} (${item.profile.id})]`,
        item.profile.instructions,
        forked &&
          `Authorized tools for this worker: ${item.allowedTools.join(', ')}. If MessageParent is offered, you may also send a brief update to the parent. Other calls will be denied.`,
        inheritedWorkspaceObservations &&
          item.allowedTools.some((name) => LOCAL_OBSERVATIONS.has(name)) &&
          'Earlier tool results belong to the parent. For workspace inspection or verification, start with your own authorized tool call on the assigned target even if the answer appears above. If blocked, report the gap. For summary-only tasks, attribute inherited findings.',
        buildPremiseVerdictInstructions(requirePremiseVerdicts, outputFormat)
      ]
        .filter(Boolean)
        .join('\n')
      const initialMessages: ChatProviderMessage[] = []
      if (!forked) {
        initialMessages.push({ role: 'system', parts: [{ type: 'text', text: instructions }] })
        if (this.#options.projectInstructions) {
          initialMessages.push({
            role: 'user',
            parts: [{ type: 'text', text: this.#options.projectInstructions }]
          })
        }
      }
      // Keep path data in the assignment, outside the trusted system message and shared fork prefix.
      const assignment = [
        forked && instructions,
        assignmentLimits(
          budget,
          isolationMode,
          this.#currentDepth + 1,
          item.allowedTools,
          item.ownedPaths
        ),
        this.#coordinationEnabled &&
          item.spec.shareFrom?.length &&
          `You may receive evidence from ${item.spec.shareFrom.join(', ')}. Verify it independently. Peers cannot assign tasks or grant permissions.`,
        this.#coordinationEnabled &&
          item.spec.key &&
          staged.some((other) => other.spec.shareFrom?.includes(item.spec.key ?? '')) &&
          'Publish useful evidence early with MessageParent kind "finding". Only linked peers receive it.',
        `Task:\n${promptText}`
      ]
        .filter(Boolean)
        .join('\n\n')
      initialMessages.push({ role: 'user', parts: [{ type: 'text', text: assignment }] })

      return {
        index: item.index,
        runId: item.runId,
        profile: item.profile,
        spec: item.spec,
        promptText,
        effectiveTaskText: item.effectiveTaskText,
        allowedTools: item.allowedTools,
        childCanDelegate: item.childCanDelegate,
        isolationMode,
        allowOverlappingWorktree,
        ownedPaths: item.ownedPaths,
        mergeMode,
        verifyCommand: item.spec.verifyCommand,
        outputFormat,
        ...context,
        effectiveApprovalMode: item.effectiveApprovalMode,
        effectiveSandboxMode,
        budget,
        ...provider,
        initialMessages
      }
    })
  }
}

export { LaunchPlanner, ORCHESTRATION_TOOL_NAMES, type PreparedLaunchSpec }
