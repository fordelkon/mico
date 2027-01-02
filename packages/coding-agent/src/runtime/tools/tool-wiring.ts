import { createHash } from 'node:crypto'
import type { CacheRetention, ChatProviderMessage } from '@mico/ai-providers'
import type { ChatSkillInvocationPart, MemoryContext, SubagentRunRecord } from '@mico/protocol'
import * as z from 'zod'
import type { SubagentCoordinator } from '../../agents/orchestration/coordinator'
import { subagentSettlementKey } from '../../agents/orchestration/tools'
import { isSettledSubagentState, type SubagentForkContext } from '../../agents/orchestration/types'
import { estimateTextTokens } from '../../context/budget/estimator'
import type { ExtensionRunner } from '../../extensions/runner'
import { type RegisteredAgentTool, registerTool } from '../../tools/contract/contract'
import { composeBeforeToolCall, composeToolInterceptors } from '../../tools/registry/compose'
import type { FileActivity } from '../../workspace/file-activity'
import {
  type ActiveContextFold,
  collectFoldedCallIds,
  computeFoldableSpans
} from '../../context/pipeline/folding'
import type { TurnObservations } from '../../context/observations/projection-state'
import { createReadToolResult } from '../../tools/context/read-tool-result'
import type { McpTool } from '../../ports/mcp'
import { isVerificationInput } from '../../governance/shell'
import type { CodeModeReplayStorePort, CodeModeStorePort } from '@mico/code-mode'
import type { SubagentEventSink } from '../../ports/subagent-store'
import type { ToolInterceptors } from '../../ports/tool-contract'
import type { ToolRegistry } from '../../tools/registry/registry'
import { hasMutatedWorkspaceFlag, RECORD_TASK_PROGRESS } from '@mico/protocol/schemas'
import type { SkillSnapshot } from '../../knowledge/skills/snapshot'
import type { SessionRuntimeState } from '../session/runtime'
import {
  ensureSessionCodeModeStore,
  recordSessionCodeModeMetrics
} from '../session/code-mode-state'
import {
  ensureSubagentRunStore,
  ensureSubagentTreeState,
  formatBackgroundSubagentNotice
} from '../session/subagent-state'
import {
  type CodeModePromptSummary,
  createWorkspaceRegistry,
  type SubagentPromptCapabilities,
  type SubagentWiringOptions,
  type WorkspaceToolOptions
} from './workspace-tools'
import { surfaceFileMemoryHints } from './memory-hints'
import type { PlanFenceGate } from '../guards/plan-fence-gate'
import type { SaveSkillTracker } from './save-skill-tracker'
import {
  evaluateTaintBeforeToolCall,
  observeTaintAfterToolCall,
  type SessionTaintSync
} from '../guards/taint-trifecta'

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
  readonly session: {
    readonly sessionId: string | undefined
    readonly sessionState: SessionRuntimeState
    readonly getTurnId: () => string | undefined
    readonly effectiveCacheRetention: CacheRetention
  }
  readonly workspace: {
    readonly cwd: string | null
    readonly projectId: string | null
    readonly sources:
      | {
          readonly skills?: SkillSnapshot
          readonly projectInstructions: string | null
        }
      | undefined
    readonly automaticSkills: boolean
    readonly invocation: ChatSkillInvocationPart | undefined
    readonly enableObservations: boolean | undefined
    readonly observations: TurnObservations | undefined
    readonly memory: MemoryContext | undefined
    readonly mcpTools: readonly McpTool[] | undefined
    readonly mcpToolIndex: ReadonlyMap<string, McpTool>
  }
  readonly tools: {
    readonly onlyBuiltInTools: readonly string[] | undefined
    readonly extensions: ExtensionRunner | undefined
    readonly toolOptions: WorkspaceToolOptions
    readonly codeModeStore: CodeModeStorePort | undefined
    readonly codeModeReplay: CodeModeReplayStorePort | undefined
  }
  readonly guards: {
    readonly saveSkillTracker: SaveSkillTracker
    readonly planFence: PlanFenceGate
    readonly activity: FileActivity
    readonly syncSessionTaint: SessionTaintSync
  }
  readonly callbacks: {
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
}

interface BuiltTurnTools {
  readonly registry: ToolRegistry | undefined
  readonly coordinator: SubagentCoordinator | undefined
  readonly noticePolicyKey: string | undefined
  readonly foldContextAvailable: boolean
  readonly codeModeAgentTools: readonly string[]
  readonly codeModePromptSummary: CodeModePromptSummary | undefined
  readonly subagentCapabilities: SubagentPromptCapabilities
}

function buildTurnToolRegistry(input: BuildTurnToolRegistryInput): BuiltTurnTools {
  const { sessionId, sessionState, getTurnId, effectiveCacheRetention } = input.session
  const {
    cwd,
    projectId,
    sources: workspace,
    automaticSkills,
    invocation,
    enableObservations,
    observations,
    memory,
    mcpTools,
    mcpToolIndex
  } = input.workspace
  const { onlyBuiltInTools, extensions, toolOptions, codeModeStore, codeModeReplay } = input.tools
  const { saveSkillTracker, planFence, activity, syncSessionTaint } = input.guards
  const { recordContextFold, getLatestFoldHistory, getForkContext } = input.callbacks
  const unrestricted = onlyBuiltInTools === undefined
  const { activeTools, activeFolds, mutatedCodeModeCallIds, surfacedMemoryHintPaths } = sessionState

  const combinedCustomTools: RegisteredAgentTool[] = []
  const saveSkillTool = saveSkillTracker.createTool()
  if (saveSkillTool) combinedCustomTools.push(saveSkillTool)
  if (unrestricted && toolOptions.customTools) {
    combinedCustomTools.push(...toolOptions.customTools)
  }
  if (
    unrestricted &&
    enableObservations === true &&
    observations &&
    (toolOptions.toolProfile ?? 'full') !== 'full' &&
    !combinedCustomTools.some((tool) => tool.definition.name === 'ReadToolResult')
  ) {
    combinedCustomTools.push(registerTool(createReadToolResult(observations)))
  }

  const codeModeHints: string[] = []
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
    return activeTools.evaluateBeforeToolCall(context, lookupMcpAnnotations)
  }, checkTurnPolicy)

  const createRuntimeAfterToolCall = (
    hintSink?: (hints: readonly string[]) => void
  ): NonNullable<ToolInterceptors['afterToolCall']> => {
    return async (context) => {
      const { toolName, input: toolInput, output } = context
      if (toolName === 'SaveSkill') {
        if (context.isError && context.errorKind === 'denied') {
          saveSkillTracker.onSaveSkillDismissed()
        } else if (!context.isError) {
          saveSkillTracker.onSaveSkillSuccess()
        }
      }
      if (toolName === 'RunCode' && hasMutatedWorkspaceFlag(context.details)) {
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
        sessionState.stepsSinceLastVerify = 0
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
        sessionState.stepsSinceLastVerify += 1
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
        sessionState.stepsSinceLastVerify += 1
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
    includeTools: onlyBuiltInTools ?? toolOptions.includeTools,
    customTools: combinedCustomTools,
    observations,
    mcpTools,
    getInitialTaint: () => {
      const inherited = toolOptions.getInitialTaint?.()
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
              if (existingIndex >= 0) {
                const previous = activeFolds[existingIndex]
                const prevIds = previous.coveredToolCallIds
                const idsChanged =
                  (prevIds?.length ?? 0) !== (normalizedIds?.length ?? 0) ||
                  (prevIds !== undefined &&
                    normalizedIds !== undefined &&
                    prevIds.some((id, index) => id !== normalizedIds[index]))
                if (previous.gist !== gist || idsChanged) {
                  observations.unmarkFoldApplied(spanKey)
                }
                activeFolds[existingIndex] = nextFold
              } else {
                activeFolds.push(nextFold)
              }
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
  workspaceToolOptions.sessionRules ??= sessionState.sessionRules
  const upstreamOnCodeModeEvent = toolOptions.codeMode?.onCodeModeEvent
  workspaceToolOptions.codeMode = {
    ...toolOptions.codeMode,
    store: toolOptions.codeMode?.store ?? codeModeStore,
    replayStore: toolOptions.codeMode?.replayStore ?? codeModeReplay,
    onCodeModeEvent: (event) => {
      if (event.type === 'completed') recordSessionCodeModeMetrics(sessionState, event.metrics)
      upstreamOnCodeModeEvent?.(event)
    }
  }
  const configuredSubagents = toolOptions.subagents
  // Task graph evidence can refer to previous workers even when delegation is filtered out.
  if (configuredSubagents?.enabled !== false) {
    if (configuredSubagents?.store) {
      ensureSubagentRunStore(sessionState, configuredSubagents.store)
    } else if (sessionState.subagentRunStore) {
      workspaceToolOptions.subagents = {
        ...configuredSubagents,
        store: sessionState.subagentRunStore
      }
    }
  }
  let turnCoordinator: SubagentCoordinator | undefined
  let noticePolicyKey: string | undefined
  const bindSubagents = (): SubagentWiringOptions => {
    const effectiveRunStore = ensureSubagentRunStore(sessionState)
    const effectiveTreeState =
      configuredSubagents?.sharedTreeState ??
      ensureSubagentTreeState(sessionState, {
        maxActiveWorkers: configuredSubagents?.maxActiveWorkers,
        fileLeases: configuredSubagents?.fileLeases
      })
    const effectiveEventSink = composeSubagentEventSinks(
      sessionState.subagentEventSink,
      configuredSubagents?.eventSink
    )
    const noticeFor = (run: SubagentRunRecord) => {
      if (
        !noticePolicyKey ||
        run.sessionId !== sessionId ||
        run.delegationDepth !== 1 ||
        !isSettledSubagentState(run.state) ||
        !effectiveTreeState.liveHandles.get(run.runId)?.isBackground
      )
        return undefined
      return {
        key: subagentSettlementKey(run),
        text: formatBackgroundSubagentNotice(run),
        policyKey: noticePolicyKey
      }
    }
    const durableStore = effectiveRunStore.bindBackgroundNotices?.(noticeFor)
    const memoryNotices: SubagentEventSink | undefined = !durableStore
      ? {
          emit(event) {
            if (
              event.type !== 'run_snapshot' ||
              effectiveTreeState.sessionAbortController.signal.aborted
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
    return {
      ...configuredSubagents,
      getForkContext: configuredSubagents?.getForkContext ?? getForkContext,
      store: durableStore ?? effectiveRunStore,
      eventSink: composeSubagentEventSinks(memoryNotices, effectiveEventSink),
      sharedTreeState: effectiveTreeState,
      onCoordinatorCreated: (coordinator) => {
        turnCoordinator = coordinator
        sessionState.subagentCoordinator = coordinator
        configuredSubagents?.onCoordinatorCreated?.(coordinator)
      }
    }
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
  } else {
    workspaceToolOptions.interceptors = composeToolInterceptors(baseInterceptors, {
      beforeToolCall: (context) => activeTools.evaluateBeforeToolCall(context, lookupMcpAnnotations)
    })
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
  let subagentCapabilities: SubagentPromptCapabilities = {
    coordination: false,
    writableWorkers: false
  }
  workspaceToolOptions.onSubagentPromptCapabilities = (capabilities) => {
    subagentCapabilities = capabilities
  }
  const baseRegistry =
    onlyBuiltInTools?.length !== 0 && (cwd || memory || combinedCustomTools.length)
      ? createWorkspaceRegistry(cwd, workspaceToolOptions, {
          codeModeStore: () => ensureSessionCodeModeStore(sessionState),
          bindSubagents
        })
      : undefined
  if (baseRegistry) {
    activeTools.syncAvailableTools(
      baseRegistry.definitions.map((definition) => definition.name),
      effectiveCacheRetention
    )
  }
  const prefixToolNames = activeTools.getPrefixToolNames()
  const registry =
    baseRegistry && prefixToolNames !== null
      ? baseRegistry.withActiveTools(prefixToolNames)
      : baseRegistry

  const tools = registry?.definitions.map((tool) => tool.name).sort()
  const hasSubagentOrchestration = Boolean(
    tools?.includes('SpawnAgent') || tools?.includes('WaitAgents')
  )
  if (
    configuredSubagents?.enabled !== false &&
    !configuredSubagents?.foregroundOnly &&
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
    codeModeAgentTools: tools?.includes('RunCode') ? bridgeTools : [],
    codeModePromptSummary: tools?.includes('RunCode') ? codeModePromptSummary : undefined,
    subagentCapabilities
  }
}

export { buildTurnToolRegistry }
