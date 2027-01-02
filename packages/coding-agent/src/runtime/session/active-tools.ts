import type { BeforeToolCallContext, BeforeToolCallDecision } from '../../ports/tool-contract'
import type { CacheRetention } from '@mico/ai-providers'
import {
  buildMcpGateNotice,
  createMcpAnnotationPredicate,
  type McpAnnotationGate,
  type McpToolAnnotationLookup,
  type ToolCallPredicate,
  type ToolCallPredicateDecision
} from '../../tools/mcp/annotation-gate'

interface SetActiveToolsOptions {
  /** Force rebuilding the Token-0 `tools` and `systemPrompt` prefix even mid-session. */
  rebuildPrefix?: boolean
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
