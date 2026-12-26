import type { CacheRetention, ChatProviderMessage } from '@mico/ai-providers'
import type { ChatSkillInvocationPart } from '@mico/protocol'
import type { SessionTurnState } from '../session-runtime'
import { estimateTextTokens } from '../../context/context-estimator'
import { computeFoldableSpans } from '../../context/foldable-spans'
import type { TurnObservations } from '../../context/observations'
import type { ActiveContextFold } from '../../context/provider-input'
import { isVerificationInput } from '../../extensions/builtin/verification-command'
import type { ExtensionRunner } from '../../extensions/runner'
import type { MemoryContext } from '../../memory/schema'
import { registerTool, type RegisteredAgentTool } from '../../tools/contract'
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
import {
  createWorkspaceTools,
  type ResearchForkContext,
  type WorkspaceToolOptions
} from '../workspace-tools'
import type { FileActivity } from '../../workspace/file-activity'
import type { WorkspaceDiscovery, WorkspaceSources } from '../../workspace/sources'
import { createProgramHintChannel, surfaceFileMemoryHints } from './memory-hints'
import type { PlanFenceGate } from './plan-fence-gate'
import { collectFoldedCallIds } from './ring-assembly'
import type { SaveSkillTracker } from './save-skill-tracker'
import {
  applySessionTaintGetters,
  evaluateTaintBeforeToolCall,
  observeTaintAfterToolCall,
  type SessionTaintSync
} from './taint-trifecta'

function composeToolInterceptors(
  base: ToolInterceptors | undefined,
  before: ToolInterceptors['beforeToolCall'],
  after: NonNullable<ToolInterceptors['afterToolCall']>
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
        if (basePatch.output !== undefined) output = basePatch.output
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

interface BuildTurnToolRegistryInput {
  readonly cwd: string | null
  readonly projectId: string | null
  readonly sessionId: string | undefined
  readonly sessionState: SessionTurnState | undefined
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
  readonly getResearchForkContext: () => ResearchForkContext | undefined
}

interface BuiltTurnTools {
  readonly registry: ToolRegistry | undefined
  readonly foldContextAvailable: boolean
  readonly getStepsSinceLastVerify: () => number
}

function buildTurnToolRegistry(input: BuildTurnToolRegistryInput): BuiltTurnTools {
  const {
    cwd,
    projectId,
    sessionId,
    sessionState,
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
    getResearchForkContext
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
  const programHints = createProgramHintChannel()
  const activeTools = sessionState?.activeTools
  const lookupMcpAnnotations = (serverId: string, toolName: string) =>
    mcpToolIndex.get(`${serverId}:${toolName}`)?.annotations

  const runtimeBeforeToolCall: NonNullable<ToolInterceptors['beforeToolCall']> = async (
    context
  ) => {
    if (activeTools) {
      const activeDecision = await activeTools.evaluateBeforeToolCall(context, lookupMcpAnnotations)
      if (activeDecision && activeDecision.action !== 'allow') {
        return activeDecision
      }
    }
    const taintDecision = evaluateTaintBeforeToolCall(context, { sessionState, mcpToolIndex })
    if (taintDecision) return taintDecision
    return planFence.evaluateBeforeToolCall(context)
  }

  const createRuntimeAfterToolCall = (
    hintSink?: (hints: readonly string[]) => void
  ): NonNullable<ToolInterceptors['afterToolCall']> => {
    return async (context) => {
      const { toolName, input: toolInput, output } = context
      if (toolName === 'SaveSkill') saveSkillTracker.onSaveSkillSuccess()
      observeTaintAfterToolCall(context, { sessionState, mcpToolIndex, syncSessionTaint })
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
          return { output: `${output}\n${reminder}` }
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
      syncSessionTaint(summary.privateDataRead, summary.untrustedExternalIngested)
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
              computeFoldableSpans(getLatestFoldHistory(), collectFoldedCallIds(activeFolds)),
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
    getResearchForkContext
  }
  if (sessionState && workspaceToolOptions.sessionRules === undefined) {
    workspaceToolOptions.sessionRules = sessionState.sessionRules
  }
  applySessionTaintGetters(workspaceToolOptions, sessionState)
  if (workspaceToolOptions.delegateTask?.enabled && sessionState) {
    workspaceToolOptions.delegateTask = {
      ...workspaceToolOptions.delegateTask,
      workerStore: workspaceToolOptions.delegateTask.workerStore ?? sessionState.subagentWorkers
    }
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
    workspaceToolOptions.createProgramChildInterceptors = (parentToolCallId) =>
      composeToolInterceptors(
        baseInterceptors,
        runtimeBeforeToolCall,
        createRuntimeAfterToolCall(programHints.createSink(parentToolCallId))
      )
    workspaceToolOptions.drainProgramHints = (parentToolCallId) =>
      programHints.drain(parentToolCallId)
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

  return {
    registry,
    foldContextAvailable: Boolean(workspaceToolOptions.foldContext),
    getStepsSinceLastVerify: () =>
      sessionState ? sessionState.stepsSinceLastVerify : localStepsSinceLastVerify
  }
}

export { buildTurnToolRegistry, composeToolInterceptors }
export type { BuiltTurnTools }
