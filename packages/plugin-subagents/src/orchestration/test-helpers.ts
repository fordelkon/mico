import type {
  ToolBatchRequest,
  ToolCall,
  ToolErrorKind,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolExecutionTrace,
  ToolOutputDelta
} from '@mico/agent-core'
import {
  applyAfterToolCall,
  type CodeModeToolDescriptor,
  executeToolBatch,
  preserveHookSelector,
  type RegisteredAgentTool,
  type ResolvedBeforeToolCall,
  resolveBeforeToolCall,
  snapshotToolCall,
  toCamelCaseMethodName,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolInterceptors,
  type ToolOutputFragment,
  ToolValidationError
} from '@mico/coding-agent/primitives'
import type { ChatProviderTool, ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'
import { type ApprovalMode, attenuateSandboxMode } from '@mico/protocol'
import {
  composeRegistryInterceptors,
  resolveChildApprovalMode,
  type SubagentAttenuatedChildRegistryOptions,
  type SubagentBoundRegistryOptions,
  type SubagentSandboxPosture,
  type SubagentToolExecuteOptions,
  type SubagentToolRegistry
} from './ports'

interface TestRegistryOptions {
  readonly approvalMode?: ApprovalMode
  readonly sandboxPosture?: SubagentSandboxPosture
  readonly deniedReadPaths?: readonly string[]
  readonly interceptors?: ToolInterceptors
  readonly executionBlock?: () => string | undefined
}

function classifyTestError(error: Error | undefined, fallback: ToolErrorKind): ToolErrorKind {
  if (error instanceof ToolValidationError) return error.errorKind
  if (error instanceof ToolExecutionFailureError) return error.errorKind
  return fallback
}

/**
 * Lightweight kernel-only `SubagentToolRegistry` test double built exclusively over
 * `@mico/coding-agent/primitives` (`executeToolBatch`, `resolveBeforeToolCall`,
 * `applyAfterToolCall`) for unit-testing `@mico/plugin-subagents` in isolation.
 */
class TestSubagentToolRegistry implements SubagentToolRegistry {
  readonly #cwd: string
  readonly #tools: Map<string, RegisteredAgentTool>
  readonly #options: TestRegistryOptions

  constructor(
    cwd: string,
    tools: readonly RegisteredAgentTool[],
    options: TestRegistryOptions = {}
  ) {
    this.#cwd = cwd
    this.#tools = new Map(tools.map((tool) => [tool.definition.name, tool]))
    this.#options = options
  }

  get cwd(): string {
    return this.#cwd
  }

  get deniedReadPaths(): readonly string[] | undefined {
    return this.#options.deniedReadPaths
  }

  get approvalMode(): ApprovalMode {
    return this.#options.approvalMode ?? 'ask'
  }

  get sandboxPosture(): SubagentSandboxPosture | undefined {
    return this.#options.sandboxPosture
  }

  get definitions(): readonly ChatProviderTool[] {
    return [...this.#tools.values()].map((tool) => tool.definition)
  }

  get codeModeDescriptors(): readonly CodeModeToolDescriptor[] {
    return [...this.#tools.values()].map((tool) => {
      const descriptor: CodeModeToolDescriptor = {
        name: tool.definition.name,
        namespace: tool.codeMode?.namespace ?? 'tools',
        method: tool.codeMode?.method ?? toCamelCaseMethodName(tool.definition.name),
        description: tool.definition.description,
        inputSchema: tool.definition.inputSchema
      }
      return descriptor
    })
  }

  isConcurrencySafe(call: Pick<ToolCall, 'toolName' | 'input'>): boolean {
    return this.#tools.get(call.toolName)?.isConcurrencySafe(call.input) ?? false
  }

  withAdditionalDeniedReadPaths(paths: readonly string[] | undefined): TestSubagentToolRegistry {
    if (!paths?.length) return this
    const deniedReadPaths = [...new Set([...(this.#options.deniedReadPaths ?? []), ...paths])]
    return new TestSubagentToolRegistry(this.#cwd, [...this.#tools.values()], {
      ...this.#options,
      deniedReadPaths
    })
  }

  withActiveTools(
    names: readonly string[],
    toolOverrides?: readonly RegisteredAgentTool[]
  ): TestSubagentToolRegistry {
    return new TestSubagentToolRegistry(
      this.#cwd,
      this.selectTools(names, toolOverrides),
      this.#options
    )
  }

  createAttenuatedChild(
    activeToolNames: readonly string[],
    overrides: SubagentAttenuatedChildRegistryOptions = {}
  ): TestSubagentToolRegistry {
    return this.derive(this.selectTools(activeToolNames, overrides.toolOverrides), overrides)
  }

  createBoundRegistry(
    tools: readonly RegisteredAgentTool[],
    overrides: SubagentBoundRegistryOptions = {}
  ): TestSubagentToolRegistry {
    const active = overrides.activeToolNames
    const bound = active
      ? [
          ...this.selectTools(active),
          ...tools.filter((tool) => active.includes(tool.definition.name))
        ]
      : [...tools]
    return this.derive(bound, overrides)
  }

  async execute(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks,
    _executionOptions?: SubagentToolExecuteOptions
  ): Promise<ToolExecution> {
    return this.executeSingle(snapshotToolCall(call), signal, onOutputDelta, callbacks)
  }

  async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]> {
    return executeToolBatch(request.calls, request.signal, {
      isConcurrencySafe: (call) =>
        this.#tools.get(call.toolName)?.isConcurrencySafe(call.input) ?? false,
      resolveBefore: this.#options.interceptors?.beforeToolCall
        ? (call) => resolveBeforeToolCall(call, this.#cwd, request.signal, this.#options)
        : undefined,
      execute: (call, decision) =>
        this.executeSingle(call, request.signal, request.onOutputDelta, request.callbacks, decision)
    })
  }

  private selectTools(
    names: readonly string[],
    toolOverrides?: readonly RegisteredAgentTool[]
  ): RegisteredAgentTool[] {
    const active = new Set(names)
    const replacements = toolOverrides?.length
      ? new Map(toolOverrides.map((tool) => [tool.definition.name, tool]))
      : undefined
    return [...this.#tools.values()]
      .filter((tool) => active.has(tool.definition.name))
      .map((tool) => replacements?.get(tool.definition.name) ?? tool)
  }

  private derive(
    tools: readonly RegisteredAgentTool[],
    overrides: SubagentAttenuatedChildRegistryOptions
  ): TestSubagentToolRegistry {
    const childApprovalMode = resolveChildApprovalMode(
      this.approvalMode,
      overrides.approvalMode,
      overrides.dontAsk
    )
    const childSandboxPosture: SubagentSandboxPosture | undefined =
      this.#options.sandboxPosture !== undefined
        ? {
            ...this.#options.sandboxPosture,
            mode: attenuateSandboxMode(this.#options.sandboxPosture.mode, overrides.sandboxMode)
          }
        : undefined
    const parentBlock = this.#options.executionBlock
    const childBlock = overrides.executionBlock
    const executionBlock = childBlock
      ? parentBlock
        ? () => parentBlock() ?? childBlock()
        : childBlock
      : parentBlock
    return new TestSubagentToolRegistry(overrides.cwd ?? this.#cwd, tools, {
      approvalMode: childApprovalMode,
      sandboxPosture: childSandboxPosture,
      deniedReadPaths: this.#options.deniedReadPaths,
      interceptors: composeRegistryInterceptors(this.#options.interceptors, overrides.interceptors),
      executionBlock
    })
  }

  private async executeSingle(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks,
    preResolvedBefore?: ResolvedBeforeToolCall
  ): Promise<ToolExecution> {
    const startedAt = Date.now()
    const startedPerf = performance.now()
    signal.throwIfAborted()

    let snapshot = call
    const tool = this.#tools.get(snapshot.toolName)
    let result: ChatProviderToolResultPart
    let details: JsonValue | undefined
    let structuredContent: JsonValue | undefined
    let errorKind: ToolErrorKind | undefined

    if (!tool) {
      result = this.errorResult(call, `Tool "${call.toolName}" is unavailable.`)
      errorKind = 'not_found'
    } else {
      const beforeDecision =
        preResolvedBefore ??
        (await resolveBeforeToolCall(snapshot, this.#cwd, signal, this.#options))
      if (beforeDecision.kind === 'block') {
        result = this.errorResult(call, beforeDecision.reason)
        errorKind = 'blocked'
      } else {
        let selectorViolation: string | null = null
        if (beforeDecision.kind === 'modify') {
          selectorViolation = preserveHookSelector(snapshot.input, beforeDecision.input)
          if (selectorViolation === null) {
            snapshot = { ...snapshot, input: beforeDecision.input }
          }
        }

        if (selectorViolation !== null) {
          result = this.errorResult(call, selectorViolation)
          errorKind = 'blocked'
        } else {
          const context: ToolExecutionContext = {
            toolCallId: snapshot.toolCallId,
            cwd: this.#cwd,
            deniedReadPaths: this.#options.deniedReadPaths,
            signal,
            onOutputDelta: ({ stream, delta, nestedCall }: ToolOutputFragment) => {
              if (!onOutputDelta || (!delta && !nestedCall)) return
              const output: ToolOutputDelta = {
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                stream,
                delta
              }
              if (nestedCall) {
                output.parentToolCallId = call.toolCallId
                output.nestedCall = nestedCall
              }
              onOutputDelta(output)
            }
          }
          try {
            const prepared = await tool.prepare(snapshot.input, context)
            const blocked = this.#options.executionBlock?.()
            if (blocked !== undefined) {
              result = this.errorResult(call, blocked)
              errorKind = 'blocked'
            } else {
              callbacks?.onExecutionStarted?.(snapshot, Date.now())
              try {
                const output = await prepared.execute(undefined, context)
                result = {
                  type: 'tool-result',
                  toolCallId: call.toolCallId,
                  toolName: call.toolName,
                  output: output.output,
                  isError: false
                }
                details = output.details
                structuredContent = output.structuredContent
              } catch (error) {
                if (signal.aborted) throw error
                result = this.errorResult(
                  call,
                  error instanceof Error ? error.message : 'Tool execution failed.'
                )
                errorKind = classifyTestError(
                  error instanceof Error ? error : undefined,
                  'execution'
                )
                if (error instanceof ToolExecutionFailureError) {
                  details = error.details
                }
              }
            }
          } catch (error) {
            if (signal.aborted) throw error
            result = this.errorResult(
              call,
              error instanceof Error ? error.message : 'Tool validation failed.'
            )
            errorKind = classifyTestError(error instanceof Error ? error : undefined, 'validation')
          }
        }
      }
    }

    if (this.#options.interceptors?.afterToolCall && !signal.aborted) {
      const after = await applyAfterToolCall(
        snapshot,
        this.#cwd,
        signal,
        this.#options.interceptors.afterToolCall,
        undefined,
        { result, details, errorKind }
      )
      result = after.result
      details = after.details
      errorKind = after.errorKind
    }

    const trace: ToolExecutionTrace = {
      toolCallId: snapshot.toolCallId,
      toolName: snapshot.toolName,
      input: snapshot.input,
      output: result.output,
      isError: result.isError,
      startedAt,
      finishedAt: Date.now(),
      durationMs: Math.max(0, Math.round(performance.now() - startedPerf))
    }
    if (details !== undefined) trace.details = details
    if (errorKind !== undefined) trace.errorKind = errorKind
    const execution: ToolExecution =
      structuredContent !== undefined ? { result, trace, structuredContent } : { result, trace }
    callbacks?.onExecutionSettled?.(execution)
    return execution
  }

  private errorResult(call: ToolCall, output: string): ChatProviderToolResultPart {
    return {
      type: 'tool-result',
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output,
      isError: true
    }
  }
}

export { TestSubagentToolRegistry, type TestRegistryOptions }
