import type { BeforeToolCallContext } from '@mico/coding-agent/primitives'
import type { McpToolAnnotations } from '@mico/protocol'
import * as z from 'zod'

type ToolCallPredicateDecision = { action: 'allow' } | { action: 'block'; reason: string }

type ToolCallPredicate = (
  context: BeforeToolCallContext
) => Promise<ToolCallPredicateDecision | void> | ToolCallPredicateDecision | void

interface McpAnnotationGate {
  readonly readOnlyOnly?: boolean
  readonly excludeDestructive?: boolean
  /** Optional workflow phase label (e.g. 'plan', 'review') surfaced in block notices. */
  readonly phase?: string
}

type McpToolAnnotationLookup = (
  serverId: string,
  toolName: string
) => McpToolAnnotations | undefined

const McpCallTargetSchema = z.object({
  serverId: z.string().min(1),
  tool: z.string().min(1)
})

/**
 * Creates a fail-closed `beforeToolCall` predicate gating `CallMcpTool` invocations by
 * MCP tool annotations (`readOnlyHint`, `destructiveHint`) without mutating Token-0 `tools[]`.
 * Missing annotations default conservatively (`readOnlyHint: false`, `destructiveHint: true`).
 */
function createMcpAnnotationPredicate(
  gate: McpAnnotationGate,
  lookup: McpToolAnnotationLookup
): ToolCallPredicate {
  const phaseSuffix = gate.phase?.trim() ? ` during the "${gate.phase.trim()}" phase` : ''
  return (context) => {
    if (!gate.readOnlyOnly && !gate.excludeDestructive) {
      return { action: 'allow' }
    }
    if (context.toolName !== 'CallMcpTool') {
      return { action: 'allow' }
    }
    const parsed = McpCallTargetSchema.safeParse(context.input)
    if (!parsed.success) {
      return {
        action: 'block',
        reason: `CallMcpTool is blocked${phaseSuffix}: missing valid serverId or tool name.`
      }
    }
    const { serverId, tool } = parsed.data
    const annotations = lookup(serverId, tool)
    const isReadOnly = annotations?.readOnlyHint === true
    const isDestructive = annotations !== undefined ? annotations.destructiveHint : true

    if (gate.readOnlyOnly === true && !isReadOnly) {
      return {
        action: 'block',
        reason: `MCP tool "${tool}" is blocked${phaseSuffix}: only read-only MCP tools (readOnlyHint: true) are permitted. Use SearchMcpTools with readOnly: true to find allowed tools.`
      }
    }
    if (gate.excludeDestructive === true && isDestructive) {
      return {
        action: 'block',
        reason: `MCP tool "${tool}" is blocked${phaseSuffix}: destructive MCP tools (destructiveHint: true) are disabled. Use SearchMcpTools with excludeDestructive: true to find safe tools.`
      }
    }
    return { action: 'allow' }
  }
}

function buildMcpGateNotice(gate: McpAnnotationGate | null): string {
  if (gate === null || (!gate.readOnlyOnly && !gate.excludeDestructive)) {
    return '[MCP tool gate cleared: previously restricted MCP annotation filters are lifted.]'
  }
  const phaseLabel = gate.phase?.trim() ? ` (${gate.phase.trim()} phase)` : ''
  const clauses: string[] = []
  if (gate.readOnlyOnly) clauses.push('only read-only MCP tools are permitted')
  if (gate.excludeDestructive) clauses.push('destructive MCP tools are disabled')
  return `[MCP tool gate updated${phaseLabel}: ${clauses.join('; ')}.]`
}

export { buildMcpGateNotice, createMcpAnnotationPredicate }
export type {
  McpAnnotationGate,
  McpToolAnnotationLookup,
  ToolCallPredicate,
  ToolCallPredicateDecision
}
