import type { CacheRetention } from '@mico/ai-providers'
import type { McpToolAnnotations } from '@mico/protocol'
import * as z from 'zod'
import type { BeforeToolCallContext, BeforeToolCallDecision } from './execution/interceptors'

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

interface SetActiveToolsOptions {
  /** Force rebuilding the Token-0 `tools` and `systemPrompt` prefix even mid-session. */
  rebuildPrefix?: boolean
}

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

interface ActiveToolStepState {
  readonly notice: string | null
  readonly allDisabled: boolean
}

/**
 * Cache-safe per-session active-tool & predicate controller.
 * Keeps Token-0 tool declarations and system prompt byte-identical across mid-session
 * tool narrowing, predicate updates, and MCP phase gates unless `rebuildPrefix: true`,
 * `cacheRetention === 'none'`, or previously unseen tools are added.
 */
class ActiveToolController {
  private availableToolNames?: string[]
  private activeToolNames: string[] | null = null
  private prefixToolNames: string[] | null = null
  private gatedActiveToolNames: ReadonlySet<string> | null = null
  private toolCallPredicate: ToolCallPredicate | null = null
  private mcpGate: {
    readonly gate: McpAnnotationGate
    readonly explicitLookup?: McpToolAnnotationLookup
  } | null = null
  private pendingNotice: string | null = null
  private hasRunFirstStep = false
  private lastCacheRetention: CacheRetention = 'short'

  syncAvailableTools(names: readonly string[], cacheRetention?: CacheRetention): void {
    this.availableToolNames = [...names]
    if (cacheRetention !== undefined) {
      this.lastCacheRetention = cacheRetention
    }
  }

  getPrefixToolNames(): readonly string[] | null {
    return this.prefixToolNames ? [...this.prefixToolNames] : null
  }

  getActiveTools(preview?: () => readonly string[]): string[] {
    // A synchronized empty registry is authoritative, even when a preview was available.
    const base = this.availableToolNames ?? preview?.()
    if (base === undefined) return [...(this.activeToolNames ?? [])]
    if (this.activeToolNames === null) return [...base]
    const allowed = new Set(this.activeToolNames)
    return base.filter((name) => allowed.has(name))
  }

  getMcpAnnotationGate(): McpAnnotationGate | null {
    return this.mcpGate ? { ...this.mcpGate.gate } : null
  }

  hasAnyExecutionGate(): boolean {
    return (
      this.gatedActiveToolNames !== null || this.toolCallPredicate !== null || this.mcpGate !== null
    )
  }

  setActiveTools(
    names: readonly string[],
    options?: SetActiveToolsOptions,
    cacheRetention: CacheRetention = this.lastCacheRetention
  ): void {
    const requestedSet = new Set(names)
    const effectiveActiveNames = this.availableToolNames?.filter((name) =>
      requestedSet.has(name)
    ) ?? [...names]
    const currentPrefixList = this.prefixToolNames ?? this.availableToolNames ?? []
    const currentPrefixSet = new Set(currentPrefixList)
    const addsUnseenTool =
      currentPrefixSet.size > 0 && effectiveActiveNames.some((name) => !currentPrefixSet.has(name))
    const shouldRebuildPrefix =
      options?.rebuildPrefix === true ||
      cacheRetention === 'none' ||
      !this.hasRunFirstStep ||
      addsUnseenTool

    this.activeToolNames = [...names]

    if (shouldRebuildPrefix) {
      this.prefixToolNames = [...names]
      this.gatedActiveToolNames = null
      this.pendingNotice = null
      return
    }

    // Mid-session cache-safe mode: keep Token-0 tools and system prompt byte-identical.
    const allPrefixToolsActive =
      currentPrefixSet.size > 0 && effectiveActiveNames.length === currentPrefixSet.size
    this.gatedActiveToolNames = allPrefixToolsActive ? null : new Set(effectiveActiveNames)
    this.queueNotice(
      effectiveActiveNames.length > 0
        ? `[Active tools updated: currently active tools are ${effectiveActiveNames.join(', ')}. Do not call disabled tools.]`
        : '[Active tools updated: no tools are currently enabled for this session.]'
    )
  }

  setToolCallPredicate(predicate: ToolCallPredicate | null, notice?: string): void {
    this.toolCallPredicate = predicate
    if (notice?.trim()) {
      this.queueNotice(notice.trim())
    }
  }

  setMcpAnnotationGate(gate: McpAnnotationGate | null, lookup?: McpToolAnnotationLookup): void {
    const hadGate = this.mcpGate !== null
    if (gate === null || (!gate.readOnlyOnly && !gate.excludeDestructive)) {
      this.mcpGate = null
      if (hadGate) this.queueNotice(buildMcpGateNotice(null))
      return
    }
    this.mcpGate = {
      gate: { ...gate },
      explicitLookup: lookup
    }
    this.queueNotice(buildMcpGateNotice(gate))
  }

  prepareStep(cacheRetention?: CacheRetention): ActiveToolStepState {
    if (cacheRetention !== undefined) {
      this.lastCacheRetention = cacheRetention
    }
    this.hasRunFirstStep = true
    const notice = this.pendingNotice
    this.pendingNotice = null
    return {
      notice,
      allDisabled: this.gatedActiveToolNames?.size === 0
    }
  }

  async evaluateBeforeToolCall(
    context: BeforeToolCallContext,
    fallbackMcpLookup?: McpToolAnnotationLookup
  ): Promise<BeforeToolCallDecision | undefined> {
    if (this.gatedActiveToolNames !== null && !this.gatedActiveToolNames.has(context.toolName)) {
      const activeList = this.getActiveTools()
      const activeSummary =
        activeList.length > 0
          ? `Currently active tools: ${activeList.join(', ')}.`
          : 'No tools are currently active.'
      return {
        action: 'block',
        reason: `Tool "${context.toolName}" is currently disabled. ${activeSummary}`
      }
    }
    if (this.mcpGate !== null) {
      const explicitLookup = this.mcpGate.explicitLookup
      const lookup: McpToolAnnotationLookup = (serverId, toolName) => {
        const resolved = explicitLookup?.(serverId, toolName)
        if (resolved !== undefined) return resolved
        return fallbackMcpLookup?.(serverId, toolName)
      }
      const predicate = createMcpAnnotationPredicate(this.mcpGate.gate, lookup)
      const mcpDecision = await predicate(context)
      if (mcpDecision?.action === 'block') return mcpDecision
    }
    if (this.toolCallPredicate !== null) {
      const customDecision = await this.toolCallPredicate(context)
      if (customDecision?.action === 'block') return customDecision
    }
    return undefined
  }

  reset(): void {
    this.availableToolNames = undefined
    this.hasRunFirstStep = false
    this.gatedActiveToolNames = null
    this.toolCallPredicate = null
    this.mcpGate = null
    this.pendingNotice = null
    this.prefixToolNames = this.activeToolNames !== null ? [...this.activeToolNames] : null
  }

  private queueNotice(notice: string): void {
    this.pendingNotice = this.pendingNotice ? `${this.pendingNotice}\n${notice}` : notice
  }
}

export { ActiveToolController, buildMcpGateNotice, createMcpAnnotationPredicate }
export type {
  ActiveToolStepState,
  McpAnnotationGate,
  McpToolAnnotationLookup,
  SetActiveToolsOptions,
  ToolCallPredicate,
  ToolCallPredicateDecision
}
