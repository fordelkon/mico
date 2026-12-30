import type { TelemetryContext } from '@mico/agent-core'
import {
  buildMcpCodeModeDescriptors,
  createNestedToolCallRunner,
  createStepApprovalBridge,
  type McpCodeModeToolInput
} from '@mico/plugin-code-mode'
import type { SubagentToolRegistry } from '@mico/plugin-subagents'

type CodeModeRegistry = Pick<
  SubagentToolRegistry,
  'cwd' | 'definitions' | 'codeModeDescriptors' | 'isConcurrencySafe' | 'promptApproval'
> &
  Required<Pick<SubagentToolRegistry, 'preflight' | 'execute'>>

interface CodeModeBindingOptions {
  readonly mcpTools?: readonly McpCodeModeToolInput[]
  readonly mcpGate?: (serverId: string, toolName: string) => boolean
  readonly dontAsk?: boolean
  readonly telemetry?: TelemetryContext
}

function supportsCodeMode(
  registry: SubagentToolRegistry
): registry is SubagentToolRegistry & CodeModeRegistry {
  return registry.preflight !== undefined && registry.execute !== undefined
}

/** Bind the SDK and nested calls to the same permission scope for the life of a registry. */
function createCodeModeBinding(registry: CodeModeRegistry, options: CodeModeBindingOptions = {}) {
  const mcpDescriptors =
    options.mcpTools?.length && registry.definitions.some((tool) => tool.name === 'CallMcpTool')
      ? buildMcpCodeModeDescriptors(options.mcpTools, options.mcpGate)
      : []
  const descriptors = Object.freeze([...(registry.codeModeDescriptors ?? []), ...mcpDescriptors])
  const runner = createNestedToolCallRunner({
    telemetry: options.telemetry,
    dispatch: {
      listDescriptors: () => descriptors,
      isConcurrencySafe: (toolName, input) =>
        registry.isConcurrencySafe?.({ toolName, input }) ?? false,
      async preflight(call, signal) {
        const result = await registry.preflight(call, signal)
        if (result.status === 'allow') return { status: 'allow', decision: result.decision }
        if (result.status === 'block') {
          return { status: 'block', reason: result.reason, errorKind: result.errorKind }
        }
        return {
          status: 'needs_approval',
          reason: result.reason,
          toolName: result.snapshot.toolName,
          input: result.snapshot.input,
          request: result.request
        }
      },
      execute: (call, signal, onOutputDelta, preApproved) =>
        registry.execute(call, signal, onOutputDelta, undefined, { preApproved })
    }
  })
  const requestStepApproval =
    !options.dontAsk && registry.promptApproval
      ? createStepApprovalBridge({
          cwd: registry.cwd,
          promptApproval: registry.promptApproval.bind(registry)
        })
      : undefined
  return {
    descriptors,
    toolOptions: { runner, hasMcpTools: mcpDescriptors.length > 0, requestStepApproval }
  }
}

export { createCodeModeBinding, supportsCodeMode }
