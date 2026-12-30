import {
  type AgentPlugin,
  type ApprovalPolicyPreset,
  type CoreToolPreset,
  createSession,
  definePlugin,
  defineTool,
  type KernelAgentSession,
  type PolicyGate,
  type ProviderResolver,
  resolvePolicyGate,
  type WorkspaceOperations
} from '@mico/coding-agent'
import type { ChatProvider, ThinkingSelection } from '@mico/ai-providers'
import * as z from 'zod'

interface SubagentsPluginOptions {
  /** Provider used by child subagent sessions. */
  readonly provider: ProviderResolver
  readonly thinkingEffort?: ThinkingSelection
  /** Parent policy ceiling; child workers can never escalate beyond this gate. */
  readonly parentPolicy?: ApprovalPolicyPreset
  /** Optional custom plugins passed into child sessions. */
  readonly childPlugins?: readonly AgentPlugin[]
  /** Maximum steps per subagent invocation (default: `8`). */
  readonly maxSteps?: number
  /** Maximum concurrent child sessions (default: `4`). */
  readonly maxConcurrent?: number
  readonly operations?: WorkspaceOperations
}

const SpawnSubagentInputSchema = z.strictObject({
  role: z
    .enum(['explorer', 'reviewer', 'implementer'])
    .default('explorer')
    .describe('Worker role: explorer/reviewer are read-only; implementer may propose edits.'),
  task: z.string().min(1).max(8_192).describe('Self-contained task brief for the child agent.'),
  maxSteps: z.number().int().min(1).max(32).optional()
})

/**
 * Attenuates a parent `PolicyGate` for a read-only subagent role so even if the parent
 * runs under `auto-approve`, read-only workers can never mutate workspace files or run
 * non-read-only commands.
 */
function attenuateForRole(
  parentGate: PolicyGate,
  role: 'explorer' | 'reviewer' | 'implementer'
): PolicyGate {
  if (role === 'implementer') return parentGate
  const gate: PolicyGate = {
    async authorize(request, context) {
      if (
        request.operation.kind !== 'read-only' &&
        request.operation.kind !== 'file-read' &&
        !(request.operation.kind === 'command' && request.operation.intent === 'read_only')
      ) {
        return {
          decision: 'deny',
          reason: `Read-only subagent role "${role}" cannot execute "${request.toolName}".`
        }
      }
      return parentGate.authorize(request, context)
    }
  }
  if (parentGate.revalidate) {
    return {
      authorize: (request, context) => gate.authorize(request, context),
      revalidate: (request) => parentGate.revalidate?.(request)
    }
  }
  return gate
}

/**
 * Official Subagents plugin (`@mico/plugin-subagents`) built strictly on `@mico/coding-agent`:
 * Delegated workers reuse the exact same minimal `createSession()` with narrowed tools and
 * attenuated `PolicyGate` — eliminating any duplicate second runner/compactor stack.
 */
function createSubagentsPlugin(options: SubagentsPluginOptions): AgentPlugin {
  const activeChildren = new Set<KernelAgentSession>()
  const maxConcurrent = options.maxConcurrent ?? 4
  const defaultMaxSteps = options.maxSteps ?? 8

  return definePlugin({
    name: 'mico-subagents',
    setup(api) {
      api.registerTool(
        defineTool({
          name: 'SpawnSubagent',
          description:
            'Delegate a focused subtask to an isolated child AgentSession with role-attenuated tools and permissions.',
          promptSnippet: 'Delegate focused research or scoped work to a child AgentSession.',
          inputSchema: SpawnSubagentInputSchema,
          isConcurrencySafe: (input) => input.role !== 'implementer',
          operation: (input) =>
            input.role === 'implementer'
              ? { kind: 'delegate-writable', role: input.role, ownedPaths: [] }
              : { kind: 'read-only' },
          async execute(input, ctx) {
            if (activeChildren.size >= maxConcurrent) {
              throw new Error(`Maximum concurrent subagents (${maxConcurrent}) reached.`)
            }
            const parentGate = resolvePolicyGate(options.parentPolicy)
            const childPolicy = attenuateForRole(parentGate, input.role)
            const preset: CoreToolPreset = input.role === 'implementer' ? 'minimal' : 'readonly'
            const resolvedProvider: ChatProvider =
              options.provider instanceof Function ? await options.provider() : options.provider

            const child = await createSession({
              provider: resolvedProvider,
              cwd: ctx.cwd || null,
              thinkingEffort: options.thinkingEffort,
              policy: childPolicy,
              tools: {
                preset,
                operations: options.operations
              },
              limits: {
                maxSteps: input.maxSteps ?? defaultMaxSteps
              },
              plugins: options.childPlugins
            })
            activeChildren.add(child)
            try {
              const result = await child.prompt(input.task, { signal: ctx.signal })
              return {
                output: result.text || '(subagent returned no text)',
                details: {
                  sessionId: child.id,
                  role: input.role,
                  steps: result.steps.length,
                  toolCalls: result.toolTraces.length,
                  aborted: result.aborted
                }
              }
            } finally {
              activeChildren.delete(child)
              await child.dispose()
            }
          }
        })
      )

      api.onDispose(async () => {
        const running = [...activeChildren]
        activeChildren.clear()
        await Promise.allSettled(running.map((child) => child.dispose()))
      })
    }
  })
}

export { createSubagentsPlugin, type SubagentsPluginOptions }
