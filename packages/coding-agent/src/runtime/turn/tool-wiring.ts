import { createHash } from 'node:crypto'
import type { CacheRetention, ChatProviderMessage } from '@mico/ai-providers'
import type {
  ChatSkillInvocationPart,
  CodeModeExecutionEvent,
  SubagentRunRecord
} from '@mico/protocol'
import * as z from 'zod'
import type { SubagentCoordinator } from '../../agents/orchestration/coordinator'
import { InMemorySubagentRunStore } from '../../agents/orchestration/memory-store'
import { subagentSettlementKey } from '../../agents/orchestration/tools'
import { isSettledSubagentState, type SubagentForkContext } from '../../agents/orchestration/types'
import { estimateTextTokens } from '../../context/context-estimator'
import type { ExtensionRunner } from '../../extensions/runner'
import { type RegisteredAgentTool, registerTool } from '../../tools/contract'
import { composeBeforeToolCall, composeToolInterceptors } from '../../tools/execution/compose'
import type { FileActivity } from '../../workspace/file-activity'
import { computeFoldableSpans } from '../../context/observations/foldable-spans'
import type { TurnObservations } from '../../context/observations/observations'
import { createReadToolResult } from '../../tools/read-tool-result'
import type { MemoryContext } from '../../memory/schema'
import type { McpTool } from '../../ports/mcp'
import { isVerificationInput } from '../../extensions/builtin/verification-command'
import type { ActiveContextFold } from '../../context/compression/snip-and-archive'
import type {
  CodeModeReplayStorePort,
  CodeModeStorePort,
  SubagentEventSink,
  SubagentRunStorePort
} from '../../ports'
import type { ToolInterceptors } from '../../ports/tool-contract'
import type { ToolRegistry } from '../../tools/registry'
import { RECORD_TASK_PROGRESS } from '@mico/protocol/schemas'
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
  type WorkspaceToolOptions
} from '../workspace-tools'
import { surfaceFileMemoryHints } from './memory-hints'
import type { PlanFenceGate } from './plan-fence-gate'
import { collectFoldedCallIds } from './ring-assembly'
import type { SaveSkillTracker } from './save-skill-tracker'
import {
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

function extractAppendedOutputDelta(previousOutput: string, nextOutput: string): string | null {
  if (nextOutput === previousOutput) return null
  if (nextOutput.startsWith(previousOutput)) {
    const delta = nextOutput.slice(previousOutput.length).trim()
    return delta.length > 0 ? delta : null
  }
  return null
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
  readonly getTurnId: () => string | undefined
  readonly sessionState: SessionTurnState | undefined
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
    getTurnId,
    sessionState,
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

  const checkTurnPolicy = composeBeforeToolCall(
    (context) =>
      evaluateTaintBeforeToolCall(context, {
        sessionState,
        mcpToolIndex,
        sandboxPosture: toolOptions.sandboxPosture,
        currentTurnId: getTurnId()
      }),
    (context) => planFence.evaluateBeforeToolCall(context)
  )
  const runtimeBeforeToolCall = composeBeforeToolCall((context) => {
    if (context.toolName === 'RunCode') codeModeHints.length = 0
    return activeTools?.evaluateBeforeToolCall(context, lookupMcpAnnotations)
  }, checkTurnPolicy)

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
        turnId: getTurnId()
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
    getInitialTaint: () => {
      const inherited = toolOptions.getInitialTaint?.()
      if (!sessionState) return inherited
      return {
        privateDataRead: sessionState.privateDataRead || Boolean(inherited?.privateDataRead),
        untrustedExternalIngested:
          sessionState.untrustedExternalIngested || Boolean(inherited?.untrustedExternalIngested)
      }
    },
    onTaintObserved: (summary) => {
      const turnId = getTurnId()
      syncSessionTaint(
        summary.privateDataRead,
        summary.untrustedExternalIngested,
        turnId !== undefined ? { taintedTurnId: turnId } : undefined
      )
      toolOptions.onTaintObserved?.(summary)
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
    sessionId
  }
  if (sessionState && workspaceToolOptions.sessionRules === undefined) {
    workspaceToolOptions.sessionRules = sessionState.sessionRules
  }
  workspaceToolOptions.codeMode = {
    ...toolOptions.codeMode,
    store:
      toolOptions.codeMode?.store ??
      codeModeStore ??
      (sessionState ? ensureSessionCodeModeStore(sessionState) : undefined),
    replayStore: toolOptions.codeMode?.replayStore ?? codeModeReplay,
    onCodeModeEvent: (event) => {
      if (event.type === 'completed') recordSessionCodeModeMetrics(sessionState, event.metrics)
      toolOptions.codeMode?.onCodeModeEvent?.(event)
      onCodeModeEvent?.(event)
    }
  }
  const configuredSubagents = toolOptions.subagents
  let turnCoordinator: SubagentCoordinator | undefined
  let noticePolicyKey: string | undefined
  if (configuredSubagents?.enabled !== false) {
    const effectiveRunStore: SubagentRunStorePort = sessionState
      ? ensureSubagentRunStore(sessionState, configuredSubagents?.store)
      : (configuredSubagents?.store ?? new InMemorySubagentRunStore())
    const effectiveTreeState = sessionState
      ? (configuredSubagents?.sharedTreeState ??
        ensureSubagentTreeState(sessionState, {
          maxActiveWorkers: configuredSubagents?.maxActiveWorkers,
          fileLeases: configuredSubagents?.fileLeases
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
      getForkContext: configuredSubagents?.getForkContext ?? getForkContext,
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
    workspaceToolOptions.interceptors = composeToolInterceptors(baseInterceptors, {
      beforeToolCall: runtimeBeforeToolCall,
      afterToolCall: runtimeAfterToolCall
    })
    workspaceToolOptions.codeModeInterceptors = composeToolInterceptors(
      baseInterceptors,
      {
        beforeToolCall: runtimeBeforeToolCall,
        afterToolCall: createRuntimeAfterToolCall((hints) => {
          codeModeHints.push(...hints)
        })
      },
      (output, context) => {
        if (context.toolName === 'RunCode') return
        const delta = extractAppendedOutputDelta(context.output, output)
        if (delta !== null) codeModeHints.push(delta)
      }
    )
    workspaceToolOptions.drainProgramHints = () => codeModeHints.splice(0)
  } else if (activeTools) {
    workspaceToolOptions.interceptors = composeToolInterceptors(baseInterceptors, {
      beforeToolCall: (context) => activeTools.evaluateBeforeToolCall(context, lookupMcpAnnotations)
    })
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

export type { BuiltTurnTools }
export { buildTurnToolRegistry }
