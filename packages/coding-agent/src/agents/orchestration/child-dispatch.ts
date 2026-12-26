import type { ToolBatchRequest, ToolCall, ToolExecution, ToolExecutionPort } from '@mico/agent-core'
import type { ChatProviderTool, JsonObject } from '@mico/ai-providers'
import {
  attenuateApprovalMode,
  attenuatePermissionMode,
  attenuateSandboxMode,
  hasMutatingSubagentTool,
  type ApprovalGrantRequest,
  type ApprovalMode,
  type McpToolAnnotations,
  type PermissionMode,
  type PermissionSessionRule,
  type SandboxMode,
  type SubagentMcpGate,
  type SubagentProfile
} from '@mico/protocol'
import * as z from 'zod'
import type { TurnObservations } from '../../context/observations'
import type { IfcTaintFlags } from '../../governance/policy/ifc-sink-policy'
import type { ToolApprovalRequest } from '../../governance/policy/types'
import type { CodeModeStepApprovalOutcome } from '../../governance/sandbox/code-mode'
import { extractBashNetworkDirection, isZeroLocalReadBashCommand } from '../../governance/shell'
import type { CodeModeToolDescriptor } from '../../ports/code-mode'
import { createRunCodeTool } from '../../tools/code-mode/run-code-tool'
import { registerTool, type RegisteredAgentTool } from '../../tools/contract'
import { executeToolBatch } from '../../tools/execution/batch'
import type { ToolInterceptors } from '../../tools/execution/interceptors'
import { createNestedToolCallRunner } from '../../tools/execution/nested-runner'
import { computeMcpToolSchemaDigest, type McpTool } from '../../tools/mcp-tools'
import { createReadToolResult } from '../../tools/read-tool-result'
import { composeRegistryInterceptors, type ToolRegistry } from '../../tools/registry'
import { spillOversizedTextToCas } from './budget-guard'
import type { ChildRegistryBuildRequest } from './types'

const CHILD_READ_HISTORY_BYTES = 8_192
const CHILD_EXTRA_TOOL_HISTORY_BYTES = 8_192
const BashCommandInputSchema = z.object({ command: z.string() })
const McpCallArgsSchema = z.object({
  serverId: z.string().min(1),
  tool: z.string().min(1)
})

type ApprovedChildStepDecisionDraft = {
  approved: true
  modifiedInput?: JsonObject
  sessionRule?: PermissionSessionRule
  grant?: ApprovalGrantRequest
}

interface ChildDispatchOptions {
  readonly runId: string
  readonly workerId: string
  readonly profile: SubagentProfile
  readonly parentToolCallId?: string
  readonly delegationDepth: number
  readonly parentRegistry: ToolRegistry
  readonly createChildRegistry?: (request: ChildRegistryBuildRequest) => ToolRegistry
  readonly allowedTools: readonly string[]
  readonly permissionMode: PermissionMode
  readonly approvalMode: ApprovalMode
  readonly sandboxMode: SandboxMode
  readonly cwd?: string
  readonly extraInterceptors?: ToolInterceptors
  readonly toolOverrides?: readonly RegisteredAgentTool[]
  readonly nestedDelegationTools?: readonly RegisteredAgentTool[]
  readonly dontAsk?: boolean
  readonly disableAutoClassifier?: boolean
  readonly workerObservations: TurnObservations
  readonly parentObservations?: TurnObservations
  readonly mcpToolCatalog?: readonly McpTool[]
  readonly resolveMcpToolAnnotations?: (
    serverId: string,
    toolName: string
  ) => McpToolAnnotations | undefined
  readonly getWorkerTaint: () => IfcTaintFlags
  readonly observeWorkerTaint: (summary: IfcTaintFlags) => void
  readonly pauseBudgetClock?: () => () => void
  readonly getRemainingToolCalls?: () => number
  readonly onToolCallsExecuted?: (count: number) => void
}

interface ChildDispatcherHandle {
  readonly registry: ToolRegistry
  readonly port: ToolExecutionPort
  readonly definitions: readonly ChatProviderTool[]
  readonly historyBudgets: ReadonlyMap<string, number>
  readonly effectivePermissionMode: PermissionMode
  readonly effectiveApprovalMode: ApprovalMode
  readonly effectiveSandboxMode: SandboxMode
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
  options: Pick<ChildDispatchOptions, 'runId' | 'workerObservations' | 'parentObservations'>
): ToolExecution {
  if (execution.result.toolName === 'ReadToolResult') return execution
  const spilled = spillOversizedTextToCas(execution.result.output, {
    observations: options.workerObservations,
    secondaryObservations: options.parentObservations,
    toolName: execution.result.toolName,
    toolCallId: execution.result.toolCallId,
    runId: options.runId,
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
  const allowedSet = new Set(options.allowedTools)
  const isWritable = hasMutatingSubagentTool(options.allowedTools)

  const parentSandboxMode: SandboxMode =
    options.parentRegistry.sandboxPosture?.mode ?? 'workspace-write'
  const requestedSandboxMode: SandboxMode = isWritable
    ? options.sandboxMode
    : attenuateSandboxMode(options.sandboxMode, 'read-only')
  const effectiveSandboxMode = attenuateSandboxMode(parentSandboxMode, requestedSandboxMode)
  const effectiveApprovalMode = attenuateApprovalMode(
    options.parentRegistry.approvalMode,
    options.dontAsk === true ? 'dont-ask' : options.approvalMode
  )
  const effectivePermissionMode = attenuatePermissionMode(
    options.parentRegistry.permissionMode,
    options.permissionMode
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

  const parentDefNames = new Set(options.parentRegistry.definitions.map((def) => def.name))
  const workerBoundByName = new Map<string, RegisteredAgentTool>()

  // First build an attenuated base registry so RunCode calls run inside the
  // exact child cwd, approval rules, grants, and interceptors.
  const baseToolOverrides = options.toolOverrides ? [...options.toolOverrides] : []
  const initialRegistry = options.createChildRegistry
    ? options.createChildRegistry({
        runId: options.runId,
        workerId: options.workerId,
        role: options.profile.id,
        parentToolCallId: options.parentToolCallId,
        allowedTools: options.allowedTools,
        permissionMode: effectivePermissionMode,
        approvalMode: effectiveApprovalMode,
        sandboxMode: effectiveSandboxMode,
        profile: options.profile,
        delegationDepth: options.delegationDepth,
        cwd: options.cwd,
        interceptors: composedChildInterceptors
      })
    : options.parentRegistry.createAttenuatedChild(options.allowedTools, {
        cwd: options.cwd,
        permissionMode: effectivePermissionMode,
        approvalMode: effectiveApprovalMode,
        sandboxMode: effectiveSandboxMode,
        mcpGate: mcpGatePredicate,
        workerId: options.workerId,
        role: options.profile.id,
        parentToolCallId: options.parentToolCallId,
        interceptors: composedChildInterceptors,
        toolOverrides: baseToolOverrides.length > 0 ? baseToolOverrides : undefined,
        dontAsk: options.dontAsk,
        disableAutoClassifier: options.disableAutoClassifier
      })

  if (allowedSet.has('ReadToolResult')) {
    workerBoundByName.set(
      'ReadToolResult',
      registerTool(createReadToolResult(options.workerObservations))
    )
  }
  if (allowedSet.has('RunCode')) {
    const childInnerToolNames = options.allowedTools.filter((name) => name !== 'RunCode')
    const childInnerRegistry = initialRegistry.withActiveTools(childInnerToolNames)
    const childMcpDescriptors: CodeModeToolDescriptor[] =
      allowedSet.has('CallMcpTool') && options.mcpToolCatalog
        ? options.mcpToolCatalog
            .filter((tool) => !mcpGatePredicate || mcpGatePredicate(tool.serverId, tool.name))
            .map((tool) => ({
              name: `${tool.serverName}:${tool.name}`,
              namespace: 'mcp',
              method: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              readOnly: tool.annotations?.readOnlyHint,
              destructive: tool.annotations?.destructiveHint,
              idempotent: tool.annotations?.idempotentHint,
              openWorld: tool.annotations?.openWorldHint,
              mcp: {
                serverId: tool.serverId,
                serverName: tool.serverName,
                toolName: tool.name,
                schemaDigest: computeMcpToolSchemaDigest(tool)
              }
            }))
        : []
    const childRunner = createNestedToolCallRunner({
      dispatch: {
        listDescriptors: () => [...childInnerRegistry.codeModeDescriptors, ...childMcpDescriptors],
        isConcurrencySafe: (toolName, input) =>
          childInnerRegistry.isConcurrencySafe({ toolName, input }),
        async preflight(call, signal) {
          const res = await childInnerRegistry.preflight(call, signal)
          if (res.status === 'allow') return { status: 'allow', decision: res.decision }
          if (res.status === 'block') {
            return { status: 'block', reason: res.reason, errorKind: res.errorKind }
          }
          return {
            status: 'needs_approval',
            reason: res.reason,
            toolName: res.snapshot.toolName,
            input: res.snapshot.input,
            request: res.request
          }
        },
        execute: (call, signal, onOutputDelta, preApproved) =>
          childInnerRegistry.execute(call, signal, onOutputDelta, undefined, { preApproved })
      }
    })
    const childSpillHook = (fullOutput: string) => {
      const handle = options.workerObservations.storeExternal(fullOutput, {
        toolName: 'RunCode',
        runId: options.runId,
        kind: 'code_mode_output'
      })
      options.parentObservations?.storeExternal(fullOutput, {
        toolName: 'RunCode',
        runId: options.runId,
        kind: 'code_mode_output'
      })
      return { handle }
    }
    workerBoundByName.set(
      'RunCode',
      registerTool(
        createRunCodeTool({
          runner: childRunner,
          hasMcpTools: childMcpDescriptors.length > 0,
          sandboxPosture: childInnerRegistry.sandboxPosture,
          getInitialTaint: options.getWorkerTaint,
          onTaintObserved: options.observeWorkerTaint,
          onSpillObservation: childSpillHook,
          requestStepApproval: options.dontAsk
            ? undefined
            : async (req, signal): Promise<CodeModeStepApprovalOutcome> => {
                const approvalReq: ToolApprovalRequest = req.preflight?.request
                  ? {
                      ...req.preflight.request,
                      reason: req.step.reason ?? req.preflight.request.reason
                    }
                  : {
                      toolCallId: `cm-step-${req.step.seq}`,
                      toolName:
                        req.step.request.kind === 'tool' ? req.step.request.toolName : 'RunCode',
                      input: req.step.request.kind === 'tool' ? req.step.request.args : {},
                      cwd: childInnerRegistry.cwd,
                      reason: req.step.reason ?? 'Subagent Code Mode step requires approval.'
                    }
                const outcome = await childInnerRegistry.promptApproval(approvalReq, signal)
                if (outcome === null || outcome === false) return { approved: false }
                if (outcome === true) return { approved: true }
                if (!outcome.approved) {
                  return outcome.feedback !== undefined
                    ? { approved: false, feedback: outcome.feedback }
                    : { approved: false }
                }
                const approvedDecision: ApprovedChildStepDecisionDraft = { approved: true }
                if (outcome.modifiedInput !== undefined) {
                  approvedDecision.modifiedInput = outcome.modifiedInput
                }
                if (outcome.sessionRule !== undefined) {
                  approvedDecision.sessionRule = outcome.sessionRule
                }
                if (outcome.grant !== undefined) {
                  approvedDecision.grant = outcome.grant
                }
                return approvedDecision
              }
        })
      )
    )
  }
  if (options.nestedDelegationTools) {
    for (const tool of options.nestedDelegationTools) {
      if (allowedSet.has(tool.definition.name)) {
        workerBoundByName.set(tool.definition.name, tool)
      }
    }
  }

  const primaryOverrides: RegisteredAgentTool[] = [...baseToolOverrides]
  const extraOnlyTools: RegisteredAgentTool[] = []
  const extraOnlyNames = new Set<string>()
  for (const [name, tool] of workerBoundByName.entries()) {
    if (parentDefNames.has(name) && !options.createChildRegistry) {
      primaryOverrides.push(tool)
    } else if (
      options.createChildRegistry &&
      initialRegistry.definitions.some((d) => d.name === name)
    ) {
      extraOnlyTools.push(tool)
      extraOnlyNames.add(name)
    } else {
      extraOnlyTools.push(tool)
      extraOnlyNames.add(name)
    }
  }

  const primaryRegistry =
    !options.createChildRegistry && primaryOverrides.length > baseToolOverrides.length
      ? options.parentRegistry.createAttenuatedChild(options.allowedTools, {
          cwd: options.cwd,
          permissionMode: effectivePermissionMode,
          approvalMode: effectiveApprovalMode,
          sandboxMode: effectiveSandboxMode,
          mcpGate: mcpGatePredicate,
          workerId: options.workerId,
          role: options.profile.id,
          parentToolCallId: options.parentToolCallId,
          interceptors: composedChildInterceptors,
          toolOverrides: primaryOverrides,
          dontAsk: options.dontAsk,
          disableAutoClassifier: options.disableAutoClassifier
        })
      : initialRegistry

  const extraRegistry =
    extraOnlyTools.length > 0
      ? primaryRegistry.createBoundRegistry(extraOnlyTools, {
          permissionMode: effectivePermissionMode,
          approvalMode: effectiveApprovalMode,
          sandboxMode: effectiveSandboxMode,
          dontAsk: options.dontAsk,
          disableAutoClassifier: options.disableAutoClassifier
        })
      : undefined

  // Assemble tool definitions in exact profile order.
  const defByName = new Map<string, ChatProviderTool>()
  for (const def of primaryRegistry.definitions) defByName.set(def.name, def)
  if (extraRegistry) {
    for (const def of extraRegistry.definitions) defByName.set(def.name, def)
  }
  const definitions: ChatProviderTool[] = []
  for (const name of options.allowedTools) {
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

  const extraToolConcurrencyMap = new Map<string, RegisteredAgentTool>(
    extraOnlyTools.map((tool) => [tool.definition.name, tool])
  )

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
        if (!allowedSet.has(rawCall.toolName)) {
          preDenied.set(
            i,
            makeDeniedExecution(
              rawCall,
              `Tool "${rawCall.toolName}" is not permitted for subagent role "${options.profile.id}". Allowed tools: ${options.allowedTools.join(', ')}.`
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

      const settledRunnable: ToolExecution[] = []
      if (runnableCalls.length > 0) {
        const hasExtraCalls =
          extraRegistry !== undefined &&
          runnableCalls.some((call) => extraOnlyNames.has(call.toolName))
        const hasPrimaryCalls = runnableCalls.some((call) => !extraOnlyNames.has(call.toolName))

        if (!hasExtraCalls) {
          // Fast path: 100% of calls belong to primaryRegistry — delegate the entire batch
          // directly so ToolRegistry.executeBatch schedules concurrent reads in parallel!
          const batchResult = await primaryRegistry.executeBatch({
            ...request,
            calls: runnableCalls,
            pauseTimer: combinedPauseTimer
          })
          settledRunnable.push(...batchResult)
        } else if (!hasPrimaryCalls && extraRegistry !== undefined) {
          const batchResult = await extraRegistry.executeBatch({
            ...request,
            calls: runnableCalls,
            pauseTimer: combinedPauseTimer
          })
          settledRunnable.push(...batchResult)
        } else if (extraRegistry !== undefined) {
          // Mixed primary + extra batch: schedule via executeToolBatch so concurrency-safe
          // calls across both registries still run concurrently while preserving barriers.
          const batchResult = await executeToolBatch(runnableCalls, request.signal, {
            isConcurrencySafe: (call) => {
              const extraTool = extraToolConcurrencyMap.get(call.toolName)
              if (extraTool) return extraTool.isConcurrencySafe(call.input)
              return true
            },
            execute: async (call) => {
              const targetRegistry = extraOnlyNames.has(call.toolName)
                ? extraRegistry
                : primaryRegistry
              const [one] = await targetRegistry.executeBatch({
                ...request,
                calls: [call],
                pauseTimer: combinedPauseTimer
              })
              return one
            }
          })
          settledRunnable.push(...batchResult)
        }
      }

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
    registry: primaryRegistry,
    port,
    definitions,
    historyBudgets,
    effectivePermissionMode,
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
