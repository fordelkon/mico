import { createHash } from 'node:crypto'
import type { CacheRetention, ChatProviderMessage } from '@mico/ai-providers'
import type {
  ChatSkillInvocationPart,
  CodeModeExecutionEvent,
  SubagentRunRecord
} from '@mico/protocol'
import * as z from 'zod'
import {
  InMemorySubagentRunStore,
  isSettledSubagentState,
  type SubagentCoordinator,
  type SubagentForkContext,
  subagentSettlementKey
} from '../../agents/orchestration'
import { estimateTextTokens } from '../../context/context-estimator'
import { computeFoldableSpans } from '../../context/foldable-spans'
import type { TurnObservations } from '../../context/observations'
import type { ActiveContextFold } from '../../context/provider-input'
import { isVerificationInput } from '../../extensions/builtin/verification-command'
import type { ExtensionRunner } from '../../extensions/runner'
import type { MemoryContext } from '../../memory/schema'
import type {
  CodeModeReplayStorePort,
  CodeModeStorePort,
  SubagentEventSink,
  SubagentRunStorePort
} from '../../ports'
import { type RegisteredAgentTool, registerTool } from '../../tools/contract'
import type { McpTool } from '../../tools/mcp-tools'
import { createReadToolResult } from '../../tools/read-tool-result'
import type {
  AfterToolCallContext,
  AfterToolCallModification,
  BeforeToolCallContext,
  BeforeToolCallDecision,
  ToolInterceptors,
  ToolRegistry
} from '../../tools/registry'
import { RECORD_TASK_PROGRESS } from '../../tools/task-progress-tool'
import type { FileActivity } from '../../workspace/file-activity'
import type { WorkspaceDiscovery, WorkspaceSources } from '../../workspace/sources'
import {
  ensureSessionCodeModeStore,
  ensureSubagentRunStore,
  ensureSubagentTreeState,
  formatBackgroundSubagentNotice,
  recordSessionCodeModeMetrics,
  type SessionTurnState
} from '../session-runtime'
import {
  type CodeModePromptSummary,
  createWorkspaceTools,
  type SubagentWiringOptions,
  type WorkspaceCodeModeOptions,
  type WorkspaceToolOptions
} from '../workspace-tools'
import { surfaceFileMemoryHints } from './memory-hints'
import type { PlanFenceGate } from './plan-fence-gate'
import { collectFoldedCallIds } from './ring-assembly'
import type { SaveSkillTracker } from './save-skill-tracker'
import {
  applySessionTaintGetters,
  evaluateTaintBeforeToolCall,
  observeTaintAfterToolCall,
  type SessionTaintSync
} from './taint-trifecta'

const RunCodeMutatedDetailsSchema = z.object({
  mutatedWorkspace: z.literal(true)
})

const ApplyEditPlanFilesDetailsSchema = z.object({
  files: z.array(z.object({ filePath: z.string().min(1) }))
})

type ComposeToolInterceptorsOptions = {
  readonly onBaseOutputDelta?: (delta: string, context: AfterToolCallContext) => void
}

function extractAppendedOutputDelta(previousOutput: string, nextOutput: string): string | null {
  if (nextOutput === previousOutput) return null
  if (nextOutput.startsWith(previousOutput)) {
    const delta = nextOutput.slice(previousOutput.length).trim()
    return delta.length > 0 ? delta : null
  }
  return null
}

function composeToolInterceptors(
  base: ToolInterceptors | undefined,
  before: ToolInterceptors['beforeToolCall'],
  after: NonNullable<ToolInterceptors['afterToolCall']>,
  options?: ComposeToolInterceptorsOptions
): ToolInterceptors {
  const composed: ToolInterceptors = {}
  if (base?.beforeToolCall || before) {
    composed.beforeToolCall = async (
      context: BeforeToolCallContext
    ): Promise<BeforeToolCallDecision | undefined> => {
      let current = context
      let modifiedDecision: Extract<BeforeToolCallDecision, { action: 'modify' }> | undefined
      if (base?.beforeToolCall) {
        const baseDecision = await base.beforeToolCall(current)
        if (baseDecision && baseDecision.action !== 'allow') {
          if (baseDecision.action === 'modify') {
            modifiedDecision = baseDecision
            current = { ...current, input: baseDecision.input }
          } else {
            return baseDecision
          }
        }
      }
      if (before) {
        const runtimeDecision = await before(current)
        if (runtimeDecision && runtimeDecision.action !== 'allow') {
          if (modifiedDecision && runtimeDecision.action === 'ask') {
            return {
              ...modifiedDecision,
              askReason: runtimeDecision.reason ?? modifiedDecision.askReason
            }
          }
          return runtimeDecision
        }
      }
      return modifiedDecision
    }
  }
  composed.afterToolCall = async (context) => {
    let output = context.output
    let details = context.details
    let isError = context.isError
    let errorKind = context.errorKind
    let modified = false

    if (base?.afterToolCall) {
      const basePatch = await base.afterToolCall(context)
      if (basePatch) {
        modified = true
        if (basePatch.output !== undefined) {
          if (options?.onBaseOutputDelta) {
            const delta = extractAppendedOutputDelta(context.output, basePatch.output)
            if (delta !== null) options.onBaseOutputDelta(delta, context)
          }
          output = basePatch.output
        }
        if (basePatch.details !== undefined) details = basePatch.details
        if (basePatch.isError !== undefined) {
          isError = basePatch.isError
          if (!basePatch.isError) errorKind = undefined
        }
      }
    }

    const nextContext: AfterToolCallContext = {
      ...context,
      output,
      isError
    }
    if (details !== undefined) nextContext.details = details
    if (errorKind !== undefined) nextContext.errorKind = errorKind
    const patch = await after(nextContext)
    if (patch) {
      modified = true
      if (patch.output !== undefined) output = patch.output
      if (patch.details !== undefined) details = patch.details
      if (patch.isError !== undefined) isError = patch.isError
    }
    if (!modified) return undefined
    const result: AfterToolCallModification = { output, isError }
    if (details !== undefined) result.details = details
    return result
  }
  return composed
}

function composeSubagentEventSinks(
  primary: SubagentEventSink | undefined,
  secondary: SubagentEventSink | undefined
): SubagentEventSink | undefined {
  if (!primary) return secondary
  if (!secondary || primary === secondary) return primary
  return {
    emit(event) {
      try {
        primary.emit(event)
      } catch {
        // Best-effort observer.
      }
      try {
        secondary.emit(event)
      } catch {
        // Best-effort observer.
      }
    }
  }
}

interface BuildTurnToolRegistryInput {
  readonly cwd: string | null
  readonly projectId: string | null
  readonly sessionId: string | undefined
  readonly turnId: string | undefined
  readonly sessionState: SessionTurnState | undefined
  readonly subagentRunStore: SubagentRunStorePort | undefined
  readonly subagentEventSink: SubagentEventSink | undefined
  readonly codeModeStore: CodeModeStorePort | undefined
  readonly codeModeReplay: CodeModeReplayStorePort | undefined
  readonly onCodeModeEvent: ((event: CodeModeExecutionEvent) => void) | undefined
  readonly workspace: WorkspaceSources | WorkspaceDiscovery | undefined
  readonly automaticSkills: boolean
  readonly invocation: ChatSkillInvocationPart | undefined
  readonly unrestricted: boolean
  readonly onlyBuiltInTools: readonly string[] | undefined
  readonly includeTools: readonly string[] | undefined
  readonly customTools: readonly RegisteredAgentTool[] | undefined
  readonly extensions: ExtensionRunner | undefined
  readonly enableObservations: boolean | undefined
  readonly observations: TurnObservations | undefined
  readonly memory: MemoryContext | undefined
  readonly mcpTools: readonly McpTool[] | undefined
  readonly mcpToolIndex: ReadonlyMap<string, McpTool>
  readonly effectiveCacheRetention: CacheRetention
  readonly toolOptions: WorkspaceToolOptions
  readonly saveSkillTracker: SaveSkillTracker
  readonly planFence: PlanFenceGate
  readonly activity: FileActivity
  readonly activeFolds: ActiveContextFold[]
  readonly surfacedMemoryHintPaths: Set<string>
  readonly syncSessionTaint: SessionTaintSync
  readonly recordContextFold:
    | ((fold: {
        spanKey: string
        gist: string
        coveredToolCallIds?: readonly string[]
        estimatedTokensSaved?: number
      }) => void)
    | undefined
  readonly getLatestFoldHistory: () => readonly ChatProviderMessage[]
  readonly getForkContext: () => SubagentForkContext | undefined
}

interface BuiltTurnTools {
  readonly registry: ToolRegistry | undefined
  readonly coordinator: SubagentCoordinator | undefined
  readonly noticePolicyKey: string | undefined
  readonly foldContextAvailable: boolean
  readonly getStepsSinceLastVerify: () => number
  readonly mutatedCodeModeCallIds: ReadonlySet<string>
  readonly codeModeAgentTools: readonly string[]
  readonly codeModePromptSummary: CodeModePromptSummary | undefined
}

function buildTurnToolRegistry(input: BuildTurnToolRegistryInput): BuiltTurnTools {
  const {
    cwd,
    projectId,
    sessionId,
    turnId,
    sessionState,
    subagentRunStore,
    subagentEventSink,
    codeModeStore,
    codeModeReplay,
    onCodeModeEvent,
    workspace,
    automaticSkills,
    invocation,
    unrestricted,
    onlyBuiltInTools,
    includeTools,
    customTools,
    extensions,
    enableObservations,
    observations,
    memory,
    mcpTools,
    mcpToolIndex,
    effectiveCacheRetention,
    toolOptions,
    saveSkillTracker,
    planFence,
    activity,
    activeFolds,
    surfacedMemoryHintPaths,
    syncSessionTaint,
    recordContextFold,
    getLatestFoldHistory,
    getForkContext
  } = input

  const combinedCustomTools = unrestricted ? [...(extensions?.getCustomTools() ?? [])] : []
  const saveSkillTool = saveSkillTracker.createTool()
  if (saveSkillTool) combinedCustomTools.push(saveSkillTool)
  if (unrestricted && customTools) combinedCustomTools.push(...customTools)
  if (
    unrestricted &&
    enableObservations === true &&
    observations &&
    (toolOptions.toolProfile ?? 'full') !== 'full' &&
    !combinedCustomTools.some((tool) => tool.definition.name === 'ReadToolResult')
  ) {
    combinedCustomTools.push(registerTool(createReadToolResult(observations)))
  }

  let localStepsSinceLastVerify = 0
  const mutatedCodeModeCallIds = sessionState?.mutatedCodeModeCallIds ?? new Set<string>()
  const codeModeHints: string[] = []
  const activeTools = sessionState?.activeTools
  const lookupMcpAnnotations = (serverId: string, toolName: string) =>
    mcpToolIndex.get(`${serverId}:${toolName}`)?.annotations

  const runtimeBeforeToolCall: NonNullable<ToolInterceptors['beforeToolCall']> = async (
    context
  ) => {
    if (context.toolName === 'RunCode') {
      codeModeHints.length = 0
    }
    if (activeTools) {
      const activeDecision = await activeTools.evaluateBeforeToolCall(context, lookupMcpAnnotations)
      if (activeDecision && activeDecision.action !== 'allow') {
        return activeDecision
      }
    }
    const taintDecision = evaluateTaintBeforeToolCall(context, {
      sessionState,
      mcpToolIndex,
      sandboxPosture: toolOptions.sandboxPosture,
      currentTurnId: turnId
    })
    if (taintDecision) return taintDecision
    return planFence.evaluateBeforeToolCall(context)
  }

  const createRuntimeAfterToolCall = (
    hintSink?: (hints: readonly string[]) => void
  ): NonNullable<ToolInterceptors['afterToolCall']> => {
    return async (context) => {
      const { toolName, input: toolInput, output } = context
      if (toolName === 'SaveSkill') {
        if (context.isError && context.errorKind === 'denied') {
          saveSkillTracker.onSaveSkillDismissed()
        } else {
          saveSkillTracker.onSaveSkillSuccess()
        }
      }
      if (
        toolName === 'RunCode' &&
        context.details !== undefined &&
        RunCodeMutatedDetailsSchema.safeParse(context.details).success
      ) {
        mutatedCodeModeCallIds.add(context.toolCallId)
      }
      observeTaintAfterToolCall(context, {
        sessionState,
        mcpToolIndex,
        syncSessionTaint,
        turnId
      })
      if (!context.isError && toolName === RECORD_TASK_PROGRESS) {
        planFence.observeTaskProgressUpdate(output)
      }
      if (!cwd || context.isError) return
      if (toolName === 'Bash' && isVerificationInput(toolInput)) {
        if (sessionState) sessionState.stepsSinceLastVerify = 0
        else localStepsSinceLastVerify = 0
        const reminder = saveSkillTracker.onVerificationSuccess(activity.unverifiedCount > 0)
        activity.clearModifications()
        if (reminder) {
          if (hintSink) {
            hintSink([reminder])
            return
          }
          return { output: `${output}\n${reminder}` }
        }
        return
      }
      if (toolName === 'ApplyEditPlan') {
        if (sessionState) sessionState.stepsSinceLastVerify += 1
        else localStepsSinceLastVerify += 1
        saveSkillTracker.onWorkspaceEdit()
        const parsedFiles = ApplyEditPlanFilesDetailsSchema.safeParse(context.details)
        if (parsedFiles.success) {
          const collectedHintLines: string[] = []
          for (const entry of parsedFiles.data.files) {
            const change = await activity.observe(cwd, 'Edit', { file_path: entry.filePath })
            if (change) {
              await planFence.captureSelfModifiedHash(change.relativePath)
              const hintMod = await surfaceFileMemoryHints({
                toolName: 'Edit',
                change,
                cwd,
                projectId,
                memory,
                surfacedPaths: surfacedMemoryHintPaths,
                output: '',
                hintSink
              })
              if (hintMod?.output?.trim()) {
                collectedHintLines.push(hintMod.output.trim())
              }
            }
          }
          if (!hintSink && collectedHintLines.length > 0) {
            return { output: `${output}\n${collectedHintLines.join('\n')}` }
          }
        }
        return
      }
      if (toolName === 'Edit' || toolName === 'Write') {
        if (sessionState) sessionState.stepsSinceLastVerify += 1
        else localStepsSinceLastVerify += 1
        saveSkillTracker.onWorkspaceEdit()
      }
      const change = await activity.observe(cwd, toolName, toolInput)
      if ((toolName === 'Edit' || toolName === 'Write') && change) {
        await planFence.captureSelfModifiedHash(change.relativePath)
      }
      return surfaceFileMemoryHints({
        toolName,
        change,
        cwd,
        projectId,
        memory,
        surfacedPaths: surfacedMemoryHintPaths,
        output,
        hintSink
      })
    }
  }
  const runtimeAfterToolCall = createRuntimeAfterToolCall()

  // Manual invocations retain resource access only for the explicitly named skill.
  const skills = automaticSkills
    ? workspace?.skills
    : unrestricted && invocation && workspace?.skills
      ? {
          ...workspace.skills,
          skills: workspace.skills.skills.map((skill) => ({
            ...skill,
            disableModelInvocation: true
          }))
        }
      : undefined
  const workspaceToolOptions: WorkspaceToolOptions = {
    ...toolOptions,
    includeTools: onlyBuiltInTools ?? includeTools,
    customTools: combinedCustomTools,
    observations,
    mcpTools,
    onProgramTaintObserved: (summary) => {
      syncSessionTaint(
        summary.privateDataRead,
        summary.untrustedExternalIngested,
        turnId !== undefined ? { taintedTurnId: turnId } : undefined
      )
      toolOptions.onProgramTaintObserved?.(summary)
    },
    onSpillObservation: observations
      ? (text, meta) =>
          observations.storeExternal(text, {
            toolName: meta.toolName,
            kind: 'mcp_result'
          })
      : undefined,
    foldContext:
      observations && unrestricted
        ? {
            listFoldableSpans: () =>
              computeFoldableSpans(getLatestFoldHistory(), collectFoldedCallIds(activeFolds), {
                mutatedToolCallIds: mutatedCodeModeCallIds
              }),
            onFold: ({ spanKey, gist, coveredToolCallIds }) => {
              const normalizedIds = coveredToolCallIds ? [...coveredToolCallIds] : undefined
              const existingIndex = activeFolds.findIndex((entry) => entry.spanKey === spanKey)
              const nextFold: ActiveContextFold = {
                spanKey,
                gist,
                coveredToolCallIds: normalizedIds
              }
              if (existingIndex >= 0) activeFolds[existingIndex] = nextFold
              else activeFolds.push(nextFold)
              observations.markFoldApplied(spanKey)
              const estimatedTokensSaved = Math.max(
                0,
                (normalizedIds?.length ?? 1) * 180 - estimateTextTokens(gist)
              )
              recordContextFold?.({
                spanKey,
                gist,
                coveredToolCallIds: normalizedIds,
                estimatedTokensSaved
              })
              return {
                foldedCalls: normalizedIds?.length ?? 0,
                estimatedTokensSaved,
                note: 'Fold recorded in working view; raw observations remain retrievable via ReadToolResult.'
              }
            }
          }
        : undefined,
    projectInstructions: workspace?.projectInstructions ?? undefined,
    skills,
    authorizedSkillIds: invocation ? [invocation.data.skillId] : [],
    memory,
    cacheRetention: effectiveCacheRetention,
    sessionId,
    getForkContext
  }
  if (sessionState && workspaceToolOptions.sessionRules === undefined) {
    workspaceToolOptions.sessionRules = sessionState.sessionRules
  }
  const effectiveCodeModeStore =
    toolOptions.codeMode?.store ??
    codeModeStore ??
    (sessionState ? ensureSessionCodeModeStore(sessionState) : undefined)
  const effectiveCodeModeReplay = toolOptions.codeMode?.replayStore ?? codeModeReplay
  const upstreamCodeModeEvent = toolOptions.codeMode?.onCodeModeEvent
  const combinedOnCodeModeEvent = (event: CodeModeExecutionEvent): void => {
    if (event.type === 'completed') {
      recordSessionCodeModeMetrics(sessionState, event.metrics)
    }
    upstreamCodeModeEvent?.(event)
    onCodeModeEvent?.(event)
  }
  const nextCodeMode: WorkspaceCodeModeOptions = {
    ...toolOptions.codeMode,
    onCodeModeEvent: combinedOnCodeModeEvent
  }
  if (effectiveCodeModeStore !== undefined) {
    nextCodeMode.store = effectiveCodeModeStore
  }
  if (effectiveCodeModeReplay !== undefined) {
    nextCodeMode.replayStore = effectiveCodeModeReplay
  }
  workspaceToolOptions.codeMode = nextCodeMode
  applySessionTaintGetters(workspaceToolOptions, sessionState)
  const configuredSubagents = toolOptions.subagents
  let turnCoordinator: SubagentCoordinator | undefined
  let noticePolicyKey: string | undefined
  if (configuredSubagents?.enabled !== false) {
    const effectiveRunStore: SubagentRunStorePort = sessionState
      ? ensureSubagentRunStore(sessionState, configuredSubagents?.store ?? subagentRunStore)
      : (configuredSubagents?.store ?? subagentRunStore ?? new InMemorySubagentRunStore())
    const effectiveTreeState = sessionState
      ? (configuredSubagents?.sharedTreeState ??
        ensureSubagentTreeState(sessionState, {
          maxActiveWorkers: configuredSubagents?.maxActiveWorkers,
          fileLeases: configuredSubagents?.fileLeases ?? toolOptions.delegateTask?.fileLeases
        }))
      : configuredSubagents?.sharedTreeState
    const effectiveEventSink = composeSubagentEventSinks(
      sessionState ? (subagentEventSink ?? sessionState.subagentEventSink) : subagentEventSink,
      configuredSubagents?.eventSink
    )
    const noticeFor = (run: SubagentRunRecord) => {
      if (
        !noticePolicyKey ||
        run.sessionId !== sessionId ||
        run.delegationDepth !== 1 ||
        !isSettledSubagentState(run.state) ||
        !effectiveTreeState?.liveHandles.get(run.runId)?.isBackground
      )
        return undefined
      return {
        key: subagentSettlementKey(run),
        text: formatBackgroundSubagentNotice(run),
        policyKey: noticePolicyKey
      }
    }
    const durableStore = effectiveRunStore.bindBackgroundNotices?.(noticeFor)
    const memoryNotices: SubagentEventSink | undefined =
      !durableStore && sessionState
        ? {
            emit(event) {
              if (
                event.type !== 'run_snapshot' ||
                effectiveTreeState?.sessionAbortController.signal.aborted
              )
                return
              const notice = noticeFor(event.run)
              if (
                !notice ||
                sessionState.subagentNotifiedSettlements.get(event.run.runId) === notice.key
              )
                return
              sessionState.subagentNotifiedSettlements.set(event.run.runId, notice.key)
              sessionState.backgroundCompletionNotices.set(notice.key, notice)
            }
          }
        : undefined
    const wiredSubagents: SubagentWiringOptions = {
      ...configuredSubagents,
      sessionId: configuredSubagents?.sessionId ?? sessionId,
      store: durableStore ?? effectiveRunStore,
      eventSink: composeSubagentEventSinks(memoryNotices, effectiveEventSink),
      sharedTreeState: effectiveTreeState,
      onCoordinatorCreated: (coordinator) => {
        turnCoordinator = coordinator
        if (sessionState) {
          sessionState.subagentCoordinator = coordinator
        }
        configuredSubagents?.onCoordinatorCreated?.(coordinator)
      }
    }
    workspaceToolOptions.subagents = wiredSubagents
  }
  const baseInterceptors =
    extensions !== undefined
      ? extensions.toToolInterceptors(toolOptions.interceptors, sessionId)
      : toolOptions.interceptors
  if (cwd) {
    workspaceToolOptions.interceptors = composeToolInterceptors(
      baseInterceptors,
      runtimeBeforeToolCall,
      runtimeAfterToolCall
    )
    workspaceToolOptions.codeModeInterceptors = composeToolInterceptors(
      baseInterceptors,
      runtimeBeforeToolCall,
      createRuntimeAfterToolCall((hints) => {
        codeModeHints.push(...hints)
      }),
      {
        onBaseOutputDelta: (delta, context) => {
          if (context.toolName !== 'RunCode') {
            codeModeHints.push(delta)
          }
        }
      }
    )
    workspaceToolOptions.drainProgramHints = () => codeModeHints.splice(0)
  } else if (activeTools) {
    workspaceToolOptions.interceptors = composeToolInterceptors(
      baseInterceptors,
      (context) => activeTools.evaluateBeforeToolCall(context, lookupMcpAnnotations),
      async () => undefined
    )
  } else if (baseInterceptors !== undefined) {
    workspaceToolOptions.interceptors = baseInterceptors
  }
  if (extensions !== undefined) {
    workspaceToolOptions.hookTimeoutMs = extensions.hookTimeoutMs
  }
  let bridgeTools: readonly string[] = []
  workspaceToolOptions.onCodeModeAgentTools = (names) => {
    bridgeTools = names
  }
  let codeModePromptSummary: CodeModePromptSummary | undefined
  workspaceToolOptions.onCodeModePromptSummary = (summary) => {
    codeModePromptSummary = summary
  }
  const baseRegistry =
    onlyBuiltInTools?.length !== 0 && (cwd || memory || combinedCustomTools.length)
      ? createWorkspaceTools(cwd, workspaceToolOptions)
      : undefined
  if (baseRegistry && activeTools) {
    activeTools.syncAvailableTools(
      baseRegistry.definitions.map((definition) => definition.name),
      effectiveCacheRetention
    )
  }
  const prefixToolNames = activeTools?.getPrefixToolNames()
  const registry =
    baseRegistry && prefixToolNames !== null && prefixToolNames !== undefined
      ? baseRegistry.withActiveTools(prefixToolNames)
      : baseRegistry

  const tools = registry?.definitions.map((tool) => tool.name).sort()
  const hasSubagentOrchestration = Boolean(
    tools?.includes('SpawnAgent') || tools?.includes('WaitAgents')
  )
  // A later turn may use a different exit hook. Keep reviewed reports behind an explicit wait.
  if (
    configuredSubagents?.enabled !== false &&
    !configuredSubagents?.foregroundOnly &&
    !configuredSubagents?.onAfterDelegate &&
    !toolOptions.delegateTask?.onAfterDelegate &&
    hasSubagentOrchestration
  ) {
    // Capture the originating policy once. A later, more restricted turn must not
    // receive background output from this turn just because it shares a session.
    noticePolicyKey = createHash('sha256')
      .update(
        JSON.stringify([
          cwd,
          projectId,
          toolOptions.parentModelKey,
          toolOptions.approvalMode,
          toolOptions.sandboxMode,
          toolOptions.deniedReadPaths,
          tools,
          configuredSubagents?.noticePermissionKey,
          configuredSubagents?.profiles,
          configuredSubagents?.allowFork
        ])
      )
      .digest('hex')
  }

  return {
    registry,
    coordinator: turnCoordinator,
    noticePolicyKey,
    foldContextAvailable: Boolean(workspaceToolOptions.foldContext),
    getStepsSinceLastVerify: () =>
      sessionState ? sessionState.stepsSinceLastVerify : localStepsSinceLastVerify,
    mutatedCodeModeCallIds,
    codeModeAgentTools: tools?.includes('RunCode') ? bridgeTools : [],
    codeModePromptSummary: tools?.includes('RunCode') ? codeModePromptSummary : undefined
  }
}

export type { BuiltTurnTools, ComposeToolInterceptorsOptions }
export { buildTurnToolRegistry, composeToolInterceptors }
