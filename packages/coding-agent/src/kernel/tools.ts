import { randomUUID } from 'node:crypto'
import type {
  ToolBatchRequest,
  ToolCall,
  ToolErrorKind,
  ToolExecution,
  ToolExecutionPort
} from '@mico/agent-core'
import type { ChatProviderTool, JsonValue } from '@mico/ai-providers'
import type { ToolPromptInfo } from '../prompt/system-prompt'
import { type BashCommandAnalyzer, createBashTool } from '../tools/bash-tool'
import {
  type AgentToolDefinition,
  defineAgentTool,
  type RegisteredAgentTool,
  registerTool,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolExecutionResult,
  ToolValidationError
} from '../tools/contract'
import { createEditTool } from '../tools/filesystem/edit-tool'
import { FileContentTracker } from '../tools/filesystem/file-content-tracker'
import { createReadTool } from '../tools/filesystem/read-tool'
import { createGlobTool, createGrepTool } from '../tools/filesystem/search-tool'
import { createWriteTool } from '../tools/filesystem/write-tool'
import { createBasicBashOperations } from '../tools/operations/process'
import type { WorkspaceOperations } from '../tools/operations/types'
import type { PluginHost } from './plugin'
import { composePolicyGate } from './policy'
import type { CoreToolPreset, PluginContext, PolicyAuthorizationRequest, PolicyGate } from './types'

/** Ergonomic single-step helper to define and register a tool for `createSession` / `PluginAPI`. */
function defineTool<Input, Output = JsonValue>(
  definition: AgentToolDefinition<Input, Output>
): RegisteredAgentTool {
  return registerTool(defineAgentTool(definition))
}

/**
 * Constructs only the minimal core workspace toolset:
 * - `'minimal'` (default, Pi-aligned): `Read`, `Write`, `Edit`, `Bash`
 * - `'readonly'`: `Read`, `Glob`, `Grep`
 * - `'none'`: `[]`
 */
function createCoreWorkspaceTools(
  cwd: string | null,
  options?: {
    preset?: CoreToolPreset
    operations?: WorkspaceOperations
    shellAnalyzer?: BashCommandAnalyzer
  }
): RegisteredAgentTool[] {
  const preset = options?.preset ?? 'minimal'
  if (cwd === null || preset === 'none') return []
  const operations = options?.operations
  const contentTracker = new FileContentTracker()
  const read = registerTool(
    createReadTool({
      operations: operations?.read,
      contentTracker
    })
  )
  if (preset === 'readonly') {
    return [
      read,
      registerTool(createGlobTool({ operations: operations?.search })),
      registerTool(createGrepTool({ operations: operations?.search }))
    ]
  }
  return [
    read,
    registerTool(
      createWriteTool({
        operations: operations?.write,
        contentTracker
      })
    ),
    registerTool(
      createEditTool({
        operations: operations?.edit,
        contentTracker
      })
    ),
    registerTool(
      createBashTool({
        operations: operations?.bash ?? createBasicBashOperations(),
        analyzer: options?.shellAnalyzer
      })
    )
  ]
}

function buildExecution(
  call: ToolCall,
  startedAt: number,
  output: string,
  options: {
    isError: boolean
    errorKind?: ToolErrorKind
    details?: JsonValue
    structuredContent?: JsonValue
  }
): ToolExecution {
  const finishedAt = Date.now()
  const trace: ToolExecution['trace'] = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    input: call.input,
    output,
    isError: options.isError,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt)
  }
  if (options.details !== undefined) trace.details = options.details
  if (options.errorKind !== undefined) trace.errorKind = options.errorKind
  const execution: ToolExecution = {
    result: {
      type: 'tool-result',
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output,
      isError: options.isError
    },
    trace
  }
  if (options.structuredContent !== undefined) {
    return { ...execution, structuredContent: options.structuredContent }
  }
  return execution
}

interface KernelToolRegistryOptions {
  readonly sessionId: string
  readonly cwd: string | null
  readonly tools: readonly RegisteredAgentTool[]
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
  readonly plugins: PluginHost
  readonly getPluginContext: (signal?: AbortSignal) => PluginContext
  readonly getPolicyGate: () => PolicyGate
}

/**
 * Single unified 3-stage deterministic tool execution pipeline (replaces 8 overlapping
 * interception layers and eliminates 3x nested registry construction):
 *   Stage 1: Active check + Plugin `onBeforeToolCall` (rewrite / block / require_approval)
 *   Stage 2: Deterministic `PolicyGate.authorize` (+ pauseTimer) + `PolicyGate.revalidate`
 *   Stage 3: Execute tool (with `invokeSiblingTool` back into this registry) + `onAfterToolResult`
 */
class KernelToolRegistry implements ToolExecutionPort {
  private readonly toolsByName = new Map<string, RegisteredAgentTool>()
  private activeNames: Set<string>
  private readonly options: KernelToolRegistryOptions

  constructor(options: KernelToolRegistryOptions) {
    this.options = options
    const includeSet = options.include ? new Set(options.include) : undefined
    const excludeSet = options.exclude ? new Set(options.exclude) : undefined
    for (const tool of options.tools) {
      const name = tool.definition.name
      if (includeSet && !includeSet.has(name)) continue
      if (excludeSet?.has(name)) continue
      this.toolsByName.set(name, tool)
    }
    this.activeNames = new Set(this.toolsByName.keys())
  }

  listNames(): readonly string[] {
    return [...this.toolsByName.keys()].filter((name) => this.activeNames.has(name))
  }

  setActive(names: readonly string[]): void {
    const next = new Set<string>()
    for (const name of names) {
      if (this.toolsByName.has(name)) next.add(name)
    }
    this.activeNames = next
  }

  /** Stable declaration list for prompt-cache preservation (active tools in registration order). */
  getProviderTools(): ChatProviderTool[] {
    const result: ChatProviderTool[] = []
    for (const [name, tool] of this.toolsByName) {
      if (this.activeNames.has(name)) result.push(tool.definition)
    }
    return result
  }

  getPromptInfos(): ToolPromptInfo[] {
    const infos: ToolPromptInfo[] = []
    for (const [name, tool] of this.toolsByName) {
      if (!this.activeNames.has(name)) continue
      const info: ToolPromptInfo = { name, description: tool.definition.description }
      if (tool.promptSnippet !== undefined) info.promptSnippet = tool.promptSnippet
      if (tool.promptGuidelines !== undefined) info.promptGuidelines = tool.promptGuidelines
      infos.push(info)
    }
    return infos
  }

  private async runSingleCall(
    call: ToolCall,
    request: ToolBatchRequest,
    depth = 0
  ): Promise<ToolExecution> {
    const startedAt = Date.now()
    const tool = this.toolsByName.get(call.toolName)
    if (!tool || !this.activeNames.has(call.toolName)) {
      const denied = buildExecution(
        call,
        startedAt,
        `Tool "${call.toolName}" is not available in this session.`,
        { isError: true, errorKind: 'blocked' }
      )
      request.callbacks?.onExecutionSettled?.(denied)
      return denied
    }

    const pluginCtx = this.options.getPluginContext(request.signal)

    // Stage 1: Plugin pre-hooks (input rewrite / block / require_approval).
    const preDecision = await this.options.plugins.runBeforeToolCall(
      {
        sessionId: this.options.sessionId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        cwd: this.options.cwd,
        signal: request.signal
      },
      pluginCtx
    )
    if (preDecision.action === 'block') {
      const blocked = buildExecution(call, startedAt, preDecision.reason, {
        isError: true,
        errorKind: 'blocked'
      })
      request.callbacks?.onExecutionSettled?.(blocked)
      return blocked
    }

    const effectiveCall: ToolCall = {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: preDecision.input
    }

    const execContext: ToolExecutionContext = {
      toolCallId: effectiveCall.toolCallId,
      cwd: this.options.cwd ?? '',
      signal: request.signal,
      approvalWait:
        request.pauseTimer !== undefined ? { pauseTimer: request.pauseTimer } : undefined,
      onOutputDelta: (fragment) => {
        const deltaPayload: Parameters<NonNullable<ToolBatchRequest['onOutputDelta']>>[0] = {
          toolCallId: effectiveCall.toolCallId,
          toolName: effectiveCall.toolName,
          stream: fragment.stream,
          delta: fragment.delta
        }
        if (fragment.nestedCall !== undefined) deltaPayload.nestedCall = fragment.nestedCall
        request.onOutputDelta?.(deltaPayload)
      },
      invokeSiblingTool: async (siblingName, siblingInput): Promise<ToolExecutionResult> => {
        if (depth >= 8) {
          throw new ToolExecutionFailureError('Maximum nested tool call depth exceeded.', {
            errorKind: 'blocked'
          })
        }
        const nestedCall: ToolCall = {
          toolCallId: `nested-${randomUUID().slice(0, 12)}`,
          toolName: siblingName,
          input: siblingInput
        }
        const nestedExec = await this.runSingleCall(
          nestedCall,
          {
            calls: [nestedCall],
            signal: request.signal,
            onOutputDelta: request.onOutputDelta,
            pauseTimer: request.pauseTimer
          },
          depth + 1
        )
        if (nestedExec.result.isError) {
          throw new ToolExecutionFailureError(nestedExec.result.output, {
            errorKind: nestedExec.trace.errorKind,
            details: nestedExec.trace.details
          })
        }
        const result: ToolExecutionResult = { output: nestedExec.result.output }
        if (nestedExec.trace.details !== undefined) result.details = nestedExec.trace.details
        if (nestedExec.structuredContent !== undefined) {
          result.structuredContent = nestedExec.structuredContent
        }
        return result
      }
    }

    let prepared: Awaited<ReturnType<RegisteredAgentTool['prepare']>>
    try {
      prepared = await tool.prepare(effectiveCall.input, execContext)
    } catch (error) {
      const errorKind: ToolErrorKind =
        error instanceof ToolValidationError ? 'validation' : 'execution'
      const message = error instanceof Error ? error.message : 'Invalid tool input.'
      const failed = buildExecution(effectiveCall, startedAt, message, {
        isError: true,
        errorKind
      })
      request.callbacks?.onExecutionSettled?.(failed)
      return failed
    }

    // Stage 2: Deterministic host-owned PolicyGate + monotone plugin wrappers + revalidation.
    const policyGate = composePolicyGate(
      this.options.getPolicyGate(),
      this.options.plugins.getPolicyWrappers()
    )
    const baseAuthRequest: PolicyAuthorizationRequest = {
      sessionId: this.options.sessionId,
      toolCallId: effectiveCall.toolCallId,
      toolName: effectiveCall.toolName,
      input: effectiveCall.input,
      operation: prepared.operation,
      cwd: this.options.cwd
    }
    const authRequest: PolicyAuthorizationRequest =
      preDecision.requireApprovalReason !== undefined
        ? { ...baseAuthRequest, pluginAskReason: preDecision.requireApprovalReason }
        : baseAuthRequest

    const decision = await policyGate.authorize(authRequest, {
      signal: request.signal,
      pauseTimer: request.pauseTimer
    })
    request.signal.throwIfAborted()
    if (decision.decision === 'deny') {
      const denied = buildExecution(effectiveCall, startedAt, decision.reason, {
        isError: true,
        errorKind: 'denied'
      })
      request.callbacks?.onExecutionSettled?.(denied)
      return denied
    }

    if (policyGate.revalidate) {
      try {
        await policyGate.revalidate(authRequest)
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Target revalidation failed after approval.'
        const denied = buildExecution(effectiveCall, startedAt, message, {
          isError: true,
          errorKind: 'denied'
        })
        request.callbacks?.onExecutionSettled?.(denied)
        return denied
      }
    }

    // Stage 3: Journal start -> Execute -> Plugin post-hooks -> Journal settle.
    const execStartedAt = Date.now()
    request.callbacks?.onExecutionStarted?.(effectiveCall, execStartedAt)

    let rawOutput: string
    let rawDetails: JsonValue | undefined
    let rawStructured: JsonValue | undefined
    let isError = false
    let errorKind: ToolErrorKind | undefined

    try {
      request.signal.throwIfAborted()
      const outcome = await prepared.execute(undefined, execContext)
      rawOutput = outcome.output
      rawDetails = outcome.details
      rawStructured = outcome.structuredContent
    } catch (error) {
      isError = true
      if (request.signal.aborted) {
        errorKind = 'aborted'
      } else if (error instanceof ToolExecutionFailureError) {
        errorKind = error.errorKind
        rawDetails = error.details
      } else if (error instanceof ToolValidationError) {
        errorKind = 'validation'
      } else {
        errorKind = 'execution'
      }
      rawOutput = error instanceof Error ? error.message : 'Tool execution failed.'
    }

    const postEvent: Parameters<PluginHost['runAfterToolResult']>[0] = {
      sessionId: this.options.sessionId,
      toolCallId: effectiveCall.toolCallId,
      toolName: effectiveCall.toolName,
      input: effectiveCall.input,
      output: rawOutput,
      isError,
      cwd: this.options.cwd,
      signal: request.signal
    }
    const enrichedPostEvent =
      rawDetails !== undefined && errorKind !== undefined
        ? { ...postEvent, details: rawDetails, errorKind }
        : rawDetails !== undefined
          ? { ...postEvent, details: rawDetails }
          : errorKind !== undefined
            ? { ...postEvent, errorKind }
            : postEvent
    const postOutcome = await this.options.plugins.runAfterToolResult(enrichedPostEvent, pluginCtx)
    const execution = buildExecution(effectiveCall, execStartedAt, postOutcome.output, {
      isError: postOutcome.isError,
      errorKind: postOutcome.isError ? (errorKind ?? 'execution') : undefined,
      details: postOutcome.details,
      structuredContent: rawStructured
    })
    request.callbacks?.onExecutionSettled?.(execution)
    return execution
  }

  async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]> {
    const allParallelSafe =
      request.calls.length > 1 &&
      request.calls.every((call) => {
        const tool = this.toolsByName.get(call.toolName)
        return (
          tool !== undefined &&
          this.activeNames.has(call.toolName) &&
          tool.isConcurrencySafe(call.input)
        )
      })
    if (allParallelSafe) {
      return Promise.all(request.calls.map((call) => this.runSingleCall(call, request)))
    }
    const results: ToolExecution[] = []
    for (const call of request.calls) {
      results.push(await this.runSingleCall(call, request))
    }
    return results
  }
}

export { createCoreWorkspaceTools, defineTool, KernelToolRegistry }
export type { KernelToolRegistryOptions }
