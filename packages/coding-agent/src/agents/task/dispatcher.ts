import type { ToolBatchRequest, ToolCall, ToolExecution } from '@mico/agent-core'
import type { ChatProviderTool, JsonObject } from '@mico/ai-providers'
import type { McpToolAnnotations, SubagentMcpGate } from '@mico/protocol/schemas'
import * as z from 'zod'
import type { TurnObservations } from '../../context/observations'
import { extractBashNetworkDirection, isZeroLocalReadBashCommand } from '../../governance/shell'
import { registerTool, type RegisteredAgentTool } from '../../tools/contract'
import { SessionApprovalRules } from '../../governance/policy'
import { createReadToolResult } from '../../tools/read-tool-result'
import type { ToolRegistry } from '../../tools/registry'
import {
  createToolProgram,
  type McpToolClassification,
  type ProgramTaintSummary,
  type ToolProgramOptions
} from '../../tools/code-mode/tool-program'
import type {
  ChildDispatcherContext,
  DelegateTaskToolOptions,
  EnforcedChildDispatcher
} from './types'
import { WORKER_EXTRA_TOOL_HISTORY_BYTES, WORKER_READ_HISTORY_BYTES } from './worker-store'

const BashCommandInputSchema = z.object({ command: z.string() })
const McpCallArgsSchema = z.object({
  serverId: z.string().min(1),
  tool: z.string().min(1)
})

function lookupMcpAnnotations(
  serverId: string,
  toolName: string,
  options: DelegateTaskToolOptions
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
  options: DelegateTaskToolOptions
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
  options: DelegateTaskToolOptions,
  observeTaint: (summary: ProgramTaintSummary) => void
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

function createEnforcedChildDispatcher(
  baseChildRegistry: ToolRegistry,
  allowedToolNames: readonly string[],
  workerObservations: TurnObservations,
  mcpGate: SubagentMcpGate | undefined,
  options: DelegateTaskToolOptions,
  dispatcherContext: ChildDispatcherContext
): EnforcedChildDispatcher {
  const allowedSet = new Set(allowedToolNames)
  const extraTools: RegisteredAgentTool[] = []
  const extraNames = new Set<string>()

  const classifyMcpTool: ToolProgramOptions['classifyMcpTool'] = (
    serverId,
    toolName
  ): McpToolClassification | undefined => {
    const annotations = lookupMcpAnnotations(serverId, toolName, options)
    if (!annotations) return undefined
    return {
      readOnly: annotations.readOnlyHint === true,
      idempotent: annotations.idempotentHint === true,
      openWorld: annotations.openWorldHint !== false
    }
  }

  // Bind worker-scoped ReadToolResult, RunToolProgram, and nested DelegateTask ONLY when
  // present in the parent-intersected allowed toolset (preserving monotonic attenuation).
  if (allowedSet.has('ReadToolResult')) {
    extraTools.push(registerTool(createReadToolResult(workerObservations)))
    extraNames.add('ReadToolResult')
  }
  if (allowedSet.has('RunToolProgram')) {
    const programReads = baseChildRegistry.withActiveTools(
      ['Read', 'Glob', 'Grep'].filter((name) => allowedSet.has(name))
    )
    const programOptions: ToolProgramOptions = {
      classifyMcpTool,
      getInitialTaint: dispatcherContext.getWorkerTaint,
      onTaintObserved: dispatcherContext.observeWorkerTaint
    }
    extraTools.push(registerTool(createToolProgram(() => programReads, programOptions)))
    extraNames.add('RunToolProgram')
  }
  if (
    allowedSet.has('DelegateTask') &&
    dispatcherContext.childCanDelegate &&
    dispatcherContext.profile.canDelegate !== undefined &&
    dispatcherContext.profile.canDelegate !== false
  ) {
    const nestedMaxDepth = Math.min(
      dispatcherContext.effectiveMaxDepth,
      dispatcherContext.profile.canDelegate.maxDepth
    )
    const nestedDelegateOptions: DelegateTaskToolOptions = {
      provider: dispatcherContext.workerProvider,
      parentRegistry: baseChildRegistry,
      parentPermissionMode: dispatcherContext.effectivePermissionMode,
      currentDepth: dispatcherContext.delegationDepth,
      maxDelegationDepth: nestedMaxDepth,
      callerCanDelegate: dispatcherContext.profile.canDelegate,
      profiles: options.profiles,
      replaceBuiltInProfiles: options.replaceBuiltInProfiles,
      resolveProvider: options.resolveProvider,
      parentModelKey: dispatcherContext.workerModelKey ?? options.parentModelKey,
      projectInstructions: options.projectInstructions,
      cacheRetention: options.cacheRetention,
      allowFork: options.allowFork,
      dontAsk: options.dontAsk,
      telemetry: dispatcherContext.workerTelemetry,
      workerStore: dispatcherContext.workerStore,
      onSpillArtifact: options.onSpillArtifact,
      parentObservations: workerObservations,
      mcpToolCatalog: options.mcpToolCatalog,
      resolveMcpToolAnnotations: options.resolveMcpToolAnnotations,
      getInitialTaint: dispatcherContext.getWorkerTaint,
      onTaintObserved: dispatcherContext.observeWorkerTaint,
      worktreePool: options.worktreePool,
      fileLeases: dispatcherContext.fileLeases,
      patchTransaction: options.patchTransaction,
      runWritableWorker: options.runWritableWorker,
      onBeforeDelegate: options.onBeforeDelegate,
      onAfterDelegate: options.onAfterDelegate,
      rootEvidence: dispatcherContext.rootEvidence,
      getRootEvidence: options.getRootEvidence,
      createWorkerId: options.createWorkerId
    }
    extraTools.push(dispatcherContext.createNestedDelegateTaskTool(nestedDelegateOptions))
    extraNames.add('DelegateTask')
  }

  // Inherit attenuated options (cwd, interceptors, onAuthorizationDecision, permissionMode,
  // isolated SessionApprovalRules) instead of constructing an unguarded empty ToolRegistry.
  const extraRegistry = baseChildRegistry.createBoundRegistry(extraTools, {
    permissionMode: dispatcherContext.effectivePermissionMode,
    sessionRules: new SessionApprovalRules(),
    dontAsk: options.dontAsk
  })
  const baseOnlyNames = allowedToolNames.filter((name) => !extraNames.has(name))
  const narrowedBase = baseChildRegistry.withActiveTools(baseOnlyNames)

  // Assemble schema-filtered tool definitions in exact profile order.
  const defByName = new Map<string, ChatProviderTool>()
  for (const def of narrowedBase.definitions) defByName.set(def.name, def)
  for (const def of extraRegistry.definitions) defByName.set(def.name, def)
  const definitions: ChatProviderTool[] = []
  for (const name of allowedToolNames) {
    const def = defByName.get(name)
    if (def) definitions.push(def)
  }

  const historyBudgets = new Map<string, number>()
  for (const def of definitions) {
    historyBudgets.set(
      def.name,
      extraNames.has(def.name) ? WORKER_EXTRA_TOOL_HISTORY_BYTES : WORKER_READ_HISTORY_BYTES
    )
  }

  const makeDeniedExecution = (call: ToolCall, reason: string): ToolExecution => {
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
        errorKind: 'denied',
        startedAt: now,
        finishedAt: now,
        durationMs: 0
      }
    }
  }

  return {
    definitions,
    historyBudgets,
    async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]> {
      const results: ToolExecution[] = []
      for (const rawCall of request.calls) {
        request.signal.throwIfAborted()
        if (!allowedSet.has(rawCall.toolName)) {
          results.push(
            makeDeniedExecution(
              rawCall,
              `Tool "${rawCall.toolName}" is not permitted for this subagent profile. Allowed tools: ${allowedToolNames.join(', ')}.`
            )
          )
          continue
        }
        const mcpBlock = checkMcpGate(rawCall, mcpGate, options)
        if (mcpBlock !== null) {
          results.push(makeDeniedExecution(rawCall, mcpBlock))
          continue
        }
        const call = applyMcpSearchGate(rawCall, mcpGate)
        const singleRequest: ToolBatchRequest = { ...request, calls: [call] }
        const settled = extraNames.has(call.toolName)
          ? await extraRegistry.executeBatch(singleRequest)
          : await narrowedBase.executeBatch(singleRequest)
        for (const execution of settled) {
          observeExecutionTaint(call, execution, options, dispatcherContext.observeWorkerTaint)
        }
        results.push(...settled)
      }
      return results
    }
  }
}

export { createEnforcedChildDispatcher }
