import type { ToolBatchRequest, ToolCall, ToolExecution, ToolExecutionPort } from '@mico/agent-core'
import type { ChatProviderTool, JsonObject } from '@mico/ai-providers'
import {
  type ApprovalMode,
  attenuateSandboxMode,
  hasMutatingSubagentTool,
  type IfcTaintFlags,
  type McpToolAnnotations,
  type SandboxMode,
  type SubagentMcpGate,
  type SubagentProfile
} from '@mico/protocol'
import * as z from 'zod'
import type { TurnObservations } from '../../context/observations/projection-state'
import { isVerificationInput } from '../../extensions/builtin/verification-command'
import { extractBashNetworkDirection, isZeroLocalReadBashCommand } from '../../governance/shell'
import type { McpTool } from '../../ports/mcp'
import type { ToolInterceptors } from '../../ports/tool-contract'
import { createCodeModeBinding } from '../../tools/code-mode/binding'
import { createRunCodeTool } from '../../tools/code-mode/run-code-tool'
import { type RegisteredAgentTool, registerTool } from '../../tools/core/contract'
import { createReadToolResult } from '../../tools/context/read-tool-result'
import {
  composeRegistryInterceptors,
  resolveChildApprovalMode,
  type ToolRegistry
} from '../../tools/core/registry'
import { spillOversizedTextToCas } from './budget-guard'
import type {
  ChildRegistryBuildRequest,
  SubagentChildRunCodeBuildContext,
  SubagentChildRunCodeToolFactory
} from './types'

const CHILD_READ_HISTORY_BYTES = 8_192
const CHILD_EXTRA_TOOL_HISTORY_BYTES = 8_192
const BashCommandInputSchema = z.object({ command: z.string() })
const McpCallArgsSchema = z.object({
  serverId: z.string().min(1),
  tool: z.string().min(1)
})

interface ChildDispatchOptions {
  readonly runId: string
  readonly workerId: string
  readonly profile: SubagentProfile
  readonly parentToolCallId?: string
  readonly delegationDepth: number
  readonly parentRegistry: ToolRegistry
  readonly createChildRegistry?: (request: ChildRegistryBuildRequest) => ToolRegistry
  readonly allowedTools: readonly string[]
  readonly approvalMode: ApprovalMode
  readonly sandboxMode: SandboxMode
  readonly cwd?: string
  readonly extraInterceptors?: ToolInterceptors
  readonly toolOverrides?: readonly RegisteredAgentTool[]
  readonly nestedDelegationTools?: readonly RegisteredAgentTool[]
  readonly messageParent?: RegisteredAgentTool
  readonly dontAsk?: boolean
  readonly disableAutoClassifier?: boolean
  readonly workerObservations: TurnObservations
  readonly parentObservations?: TurnObservations
  /** Host turn that owns persisted artifacts, distinct from the worker's runId. */
  readonly observationRunId?: string
  /** Optional custom child-scoped `RunCode` factory override (defaults to local Code Mode binding). */
  readonly createChildRunCodeTool?: SubagentChildRunCodeToolFactory
  readonly mcpToolCatalog?: readonly McpTool[]
  readonly resolveMcpToolAnnotations?: (
    serverId: string,
    toolName: string
  ) => McpToolAnnotations | undefined
  readonly getWorkerTaint: () => IfcTaintFlags
  readonly observeWorkerTaint: (summary: IfcTaintFlags) => void
  readonly pauseBudgetClock?: () => () => void
  readonly toolAdmissionBlock?: () => string | undefined
  readonly getRemainingToolCalls?: () => number
  readonly onToolCallsExecuted?: (count: number) => void
}

interface ChildDispatcherHandle {
  readonly registry: ToolRegistry
  readonly port: ToolExecutionPort
  readonly definitions: readonly ChatProviderTool[]
  readonly historyBudgets: ReadonlyMap<string, number>
  readonly effectiveApprovalMode: ApprovalMode
  readonly effectiveSandboxMode: SandboxMode
  readonly hasUnverifiedEdits: boolean
}

function buildDefaultChildRunCodeTool(ctx: SubagentChildRunCodeBuildContext): RegisteredAgentTool {
  const binding = createCodeModeBinding(ctx.innerRegistry, {
    mcpTools: ctx.allowedTools.includes('CallMcpTool') ? ctx.mcpToolCatalog : undefined,
    mcpGate: ctx.mcpGatePredicate,
    dontAsk: ctx.dontAsk
  })
  return registerTool(
    createRunCodeTool({
      ...binding.toolOptions,
      sandboxPosture: ctx.innerRegistry.sandboxPosture,
      getInitialTaint: ctx.getWorkerTaint,
      onTaintObserved: ctx.observeWorkerTaint,
      onSpillObservation: (fullOutput) => {
        const spilled = ctx.onSpillObservation(fullOutput)
        return spilled?.handle ? { handle: spilled.handle } : undefined
      }
    })
  )
}

function lookupMcpAnnotations(
  serverId: string,
  toolName: string,
  options: Pick<ChildDispatchOptions, 'mcpToolCatalog' | 'resolveMcpToolAnnotations'>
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
  options: Pick<ChildDispatchOptions, 'mcpToolCatalog' | 'resolveMcpToolAnnotations'>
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

function observeExecutionTaint(
  call: ToolCall,
  execution: ToolExecution,
  options: Pick<ChildDispatchOptions, 'mcpToolCatalog' | 'resolveMcpToolAnnotations'>,
  observeTaint: (summary: IfcTaintFlags) => void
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

function makeDeniedExecution(
  call: ToolCall,
  reason: string,
  errorKind: 'denied' | 'blocked' = 'denied'
): ToolExecution {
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
      errorKind,
      startedAt: now,
      finishedAt: now,
      durationMs: 0
    }
  }
}

function spillChildToolExecution(
  execution: ToolExecution,
  options: Pick<
    ChildDispatchOptions,
    'observationRunId' | 'workerObservations' | 'parentObservations'
  >
): ToolExecution {
  if (execution.result.toolName === 'ReadToolResult') return execution
  const spilled = spillOversizedTextToCas(execution.result.output, {
    observations: options.workerObservations,
    secondaryObservations: options.parentObservations,
    toolName: execution.result.toolName,
    toolCallId: execution.result.toolCallId,
    runId: options.observationRunId,
    kind: execution.result.isError ? 'tool_error' : 'tool_output',
    label: `${execution.result.toolName} tool output`
  })
  if (!spilled.spilled) return execution
  return {
    ...execution,
    result: {
      ...execution.result,
      output: spilled.text
    },
    trace: {
      ...execution.trace,
      output: spilled.text
    }
  }
}

/**
 * Creates a monotonically attenuated parallel child dispatcher built directly over
 * `ToolRegistry.createAttenuatedChild()` and `executeBatch()` (with `AsyncRwLock`
 * parallelism for child `Read`/`Glob`/`Grep`/`ReadToolResult`/`SpawnAgent` calls,
 * read-only approval grant inheritance, MCP gating, taint observation, CAS spillover
 * for > 8 KiB tool results, and full `pauseTimer` propagation during child approvals).
 */
function createParallelChildDispatcher(options: ChildDispatchOptions): ChildDispatcherHandle {
  const hasExplicitRunCodeOverride =
    options.toolOverrides?.some((tool) => tool.definition.name === 'RunCode') === true
  const shouldBindWorkerRunCode =
    !hasExplicitRunCodeOverride &&
    options.createChildRegistry === undefined &&
    options.allowedTools.includes('RunCode')
  const childRunCodeFactory = options.createChildRunCodeTool ?? buildDefaultChildRunCodeTool
  const effectiveAllowedTools = [...options.allowedTools]
  const allowedSet = new Set(effectiveAllowedTools)
  const isWritable = hasMutatingSubagentTool(effectiveAllowedTools)

  const parentSandboxMode: SandboxMode =
    options.parentRegistry.sandboxPosture?.mode ?? 'workspace-write'
  const requestedSandboxMode: SandboxMode = isWritable
    ? options.sandboxMode
    : attenuateSandboxMode(options.sandboxMode, 'read-only')
  const effectiveSandboxMode = attenuateSandboxMode(parentSandboxMode, requestedSandboxMode)
  const effectiveApprovalMode = resolveChildApprovalMode(
    options.parentRegistry.approvalMode,
    options.approvalMode,
    options.dontAsk
  )

  const mcpGate = options.profile.mcpGate
  const mcpGatePredicate =
    mcpGate && (mcpGate.readOnlyOnly || mcpGate.excludeDestructive)
      ? (serverId: string, toolName: string): boolean => {
          const annotations = lookupMcpAnnotations(serverId, toolName, options)
          if (!annotations) return false
          if (mcpGate.readOnlyOnly && !annotations.readOnlyHint) return false
          if (mcpGate.excludeDestructive && annotations.destructiveHint) return false
          return true
        }
      : undefined

  const mcpInterceptor: ToolInterceptors | undefined =
    mcpGate && (mcpGate.readOnlyOnly || mcpGate.excludeDestructive)
      ? {
          beforeToolCall: async (context) => {
            const blockReason = checkMcpGate(
              {
                toolCallId: context.toolCallId,
                toolName: context.toolName,
                input: context.input
              },
              mcpGate,
              options
            )
            if (blockReason !== null) {
              return { action: 'block', reason: blockReason }
            }
            return { action: 'allow' }
          }
        }
      : undefined

  const composedChildInterceptors = composeRegistryInterceptors(
    options.extraInterceptors,
    mcpInterceptor
  )

  const workerBoundByName = new Map<string, RegisteredAgentTool>()

  // First build an attenuated base registry so RunCode calls run inside the
  // exact child cwd, approval rules, grants, and interceptors.
  const baseToolOverrides = options.toolOverrides ? [...options.toolOverrides] : []
  const baseRegistry = options.createChildRegistry
    ? options.createChildRegistry({
        runId: options.runId,
        workerId: options.workerId,
        role: options.profile.id,
        parentToolCallId: options.parentToolCallId,
        allowedTools: effectiveAllowedTools,
        approvalMode: effectiveApprovalMode,
        sandboxMode: effectiveSandboxMode,
        profile: options.profile,
        delegationDepth: options.delegationDepth,
        cwd: options.cwd,
        interceptors: composedChildInterceptors
      })
    : options.parentRegistry.createAttenuatedChild(effectiveAllowedTools, {
        cwd: options.cwd,
        approvalMode: effectiveApprovalMode,
        sandboxMode: effectiveSandboxMode,
        mcpGate: mcpGatePredicate,
        subagentRunId: options.runId,
        workerId: options.workerId,
        role: options.profile.id,
        parentToolCallId: options.parentToolCallId,
        interceptors: composedChildInterceptors,
        toolOverrides: baseToolOverrides.length > 0 ? baseToolOverrides : undefined,
        dontAsk: options.dontAsk,
        disableAutoClassifier: options.disableAutoClassifier
      })
  // A factory can decline to bind RunCode. Never inherit the parent's runner as its fallback.
  const inheritedToolNames = shouldBindWorkerRunCode
    ? effectiveAllowedTools.filter((name) => name !== 'RunCode')
    : effectiveAllowedTools
  // Keep checks local to this assignment. A sibling's successful build cannot clear our edits.
  let hasUnverifiedEdits = false
  // Recheck queued calls after each write barrier and inside RunCode, even with a host registry.
  const initialRegistry = baseRegistry.createBoundRegistry([], {
    activeToolNames: inheritedToolNames,
    approvalMode: effectiveApprovalMode,
    sandboxMode: effectiveSandboxMode,
    dontAsk: options.dontAsk,
    executionBlock: options.toolAdmissionBlock,
    interceptors: {
      beforeToolCall() {
        const reason = options.toolAdmissionBlock?.()
        return reason === undefined ? undefined : { action: 'block', reason }
      },
      afterToolCall({ toolName, input, isError }) {
        if (isError) return
        if (toolName === 'Write' || toolName === 'Edit' || toolName === 'ApplyEditPlan') {
          hasUnverifiedEdits = true
        } else if (hasUnverifiedEdits && toolName === 'Bash' && isVerificationInput(input)) {
          hasUnverifiedEdits = false
        }
      }
    }
  })

  if (allowedSet.has('ReadToolResult')) {
    workerBoundByName.set(
      'ReadToolResult',
      registerTool(createReadToolResult(options.workerObservations))
    )
  }
  if (shouldBindWorkerRunCode) {
    const childInnerRegistry = initialRegistry.withActiveTools(inheritedToolNames, [
      ...workerBoundByName.values()
    ])
    const childSpillHook = (fullOutput: string) => {
      const handle = options.workerObservations.storeExternal(fullOutput, {
        toolName: 'RunCode',
        runId: options.observationRunId,
        kind: 'code_mode_output'
      })
      options.parentObservations?.storeExternal(fullOutput, {
        toolName: 'RunCode',
        runId: options.observationRunId,
        kind: 'code_mode_output'
      })
      return { handle }
    }
    const runCodeTool = childRunCodeFactory({
      innerRegistry: childInnerRegistry,
      allowedTools: effectiveAllowedTools,
      mcpToolCatalog: options.mcpToolCatalog,
      mcpGatePredicate,
      dontAsk: options.dontAsk,
      getWorkerTaint: options.getWorkerTaint,
      observeWorkerTaint: options.observeWorkerTaint,
      onSpillObservation: childSpillHook
    })
    if (runCodeTool?.definition.name === 'RunCode') {
      workerBoundByName.set('RunCode', runCodeTool)
    } else {
      allowedSet.delete('RunCode')
    }
  }
  if (options.nestedDelegationTools) {
    for (const tool of options.nestedDelegationTools) {
      if (allowedSet.has(tool.definition.name)) {
        workerBoundByName.set(tool.definition.name, tool)
      }
    }
  }

  // This worker-local channel never enters the parent registry or the RunCode bridge.
  if (options.messageParent) {
    allowedSet.add('MessageParent')
    workerBoundByName.set('MessageParent', options.messageParent)
  }

  // Schedule the entire batch together so hooks can turn a read into a write
  // barrier even when the next call starts another worker.
  const registry =
    workerBoundByName.size > 0
      ? initialRegistry.createBoundRegistry([...workerBoundByName.values()], {
          activeToolNames: [...allowedSet],
          approvalMode: effectiveApprovalMode,
          sandboxMode: effectiveSandboxMode,
          dontAsk: options.dontAsk,
          disableAutoClassifier: options.disableAutoClassifier
        })
      : initialRegistry

  // Assemble tool definitions in exact profile order.
  const defByName = new Map(registry.definitions.map((def) => [def.name, def]))
  const definitions: ChatProviderTool[] = []
  for (const name of allowedSet) {
    const def = defByName.get(name)
    if (def) definitions.push(def)
  }

  const historyBudgets = new Map<string, number>()
  for (const def of definitions) {
    historyBudgets.set(
      def.name,
      workerBoundByName.has(def.name) ? CHILD_EXTRA_TOOL_HISTORY_BYTES : CHILD_READ_HISTORY_BYTES
    )
  }

  const composePauseTimer = (
    loopPauseTimer?: (reason: string) => () => void
  ): ((reason: string) => () => void) | undefined => {
    if (!loopPauseTimer && !options.pauseBudgetClock) return undefined
    return (reason: string) => {
      const resumeLoop = loopPauseTimer?.(reason)
      const resumeBudget = options.pauseBudgetClock?.()
      let resumed = false
      return () => {
        if (resumed) return
        resumed = true
        resumeBudget?.()
        resumeLoop?.()
      }
    }
  }

  const port: ToolExecutionPort = {
    async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]> {
      request.signal.throwIfAborted()
      const combinedPauseTimer = composePauseTimer(request.pauseTimer)
      // The model may have started streaming before the deadline or an explicit wrap-up.
      const admissionBlock = options.toolAdmissionBlock?.()

      // Determine soft remaining tool-call allowance so we never crash the loop on overflow.
      const remainingAllowance =
        options.getRemainingToolCalls !== undefined
          ? options.getRemainingToolCalls()
          : request.calls.length

      let admittedCount = 0
      const preDenied = new Map<number, ToolExecution>()
      const runnableIndices: number[] = []
      const runnableCalls: ToolCall[] = []

      for (let i = 0; i < request.calls.length; i += 1) {
        const rawCall = request.calls[i]
        if (admissionBlock !== undefined) {
          preDenied.set(i, makeDeniedExecution(rawCall, admissionBlock, 'blocked'))
          continue
        }
        if (!allowedSet.has(rawCall.toolName)) {
          preDenied.set(
            i,
            makeDeniedExecution(
              rawCall,
              `Tool "${rawCall.toolName}" is not permitted for subagent role "${options.profile.id}". Allowed tools: ${[...allowedSet].join(', ')}.`
            )
          )
          continue
        }
        const mcpBlock = checkMcpGate(rawCall, mcpGate, options)
        if (mcpBlock !== null) {
          preDenied.set(i, makeDeniedExecution(rawCall, mcpBlock, 'blocked'))
          continue
        }
        if (admittedCount >= remainingAllowance) {
          preDenied.set(
            i,
            makeDeniedExecution(
              rawCall,
              `Subagent tool call budget reached; skipped "${rawCall.toolName}" so the worker can wrap up cleanly.`,
              'blocked'
            )
          )
          continue
        }
        admittedCount += 1
        runnableIndices.push(i)
        runnableCalls.push(applyMcpSearchGate(rawCall, mcpGate))
      }

      if (admittedCount > 0) {
        options.onToolCallsExecuted?.(admittedCount)
      }

      const settledRunnable = await registry.executeBatch({
        ...request,
        calls: runnableCalls,
        pauseTimer: combinedPauseTimer
      })

      const finalResults: ToolExecution[] = Array.from({ length: request.calls.length })
      for (const [index, denied] of preDenied.entries()) {
        request.callbacks?.onExecutionSettled?.(denied)
        finalResults[index] = denied
      }
      for (let r = 0; r < runnableIndices.length; r += 1) {
        const originalIndex = runnableIndices[r]
        const call = runnableCalls[r]
        const rawExecution = settledRunnable[r]
        observeExecutionTaint(call, rawExecution, options, options.observeWorkerTaint)
        finalResults[originalIndex] = spillChildToolExecution(rawExecution, options)
      }

      return finalResults
    }
  }

  return {
    registry,
    port,
    definitions,
    historyBudgets,
    get hasUnverifiedEdits() {
      return hasUnverifiedEdits
    },
    effectiveApprovalMode,
    effectiveSandboxMode
  }
}

export {
  CHILD_EXTRA_TOOL_HISTORY_BYTES,
  CHILD_READ_HISTORY_BYTES,
  createParallelChildDispatcher,
  type ChildDispatchOptions,
  type ChildDispatcherHandle
}
