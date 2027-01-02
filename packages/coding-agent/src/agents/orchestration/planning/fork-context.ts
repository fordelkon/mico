import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import type { SubagentContextMode, SubagentForkFallbackReason } from '@mico/protocol'
import { estimatePreparedContextTokens } from '../../../context/budget/estimator'
import { LOCAL_OBSERVATIONS } from '../../../ports/tool-capabilities'
import type { SubagentCoordinatorOptions } from '../types'
import { computeForkPrefixDigest } from './fork-stagger'

function hasNonEmptySettledForkPrefix(messages: readonly ChatProviderMessage[]): boolean {
  if (messages.length === 0) return false
  if (messages.length > 1) return true
  const only = messages[0]
  return !(only.role === 'assistant' && only.parts.some((part) => part.type === 'tool-call'))
}

function buildSettledForkPrefix(messages: readonly ChatProviderMessage[]): ChatProviderMessage[] {
  const cloned = structuredClone([...messages])
  const last = cloned.at(-1)
  if (last?.role === 'assistant' && last.parts.some((part) => part.type === 'tool-call')) {
    cloned.pop()
  }
  return cloned
}

interface PreparedContext {
  readonly effectiveContextMode: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly forkPrefix: readonly ChatProviderMessage[]
  readonly forkPrefixTokens: number
  readonly forkPrefixDigest?: string
  readonly prefixCacheWarm?: boolean
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly forkInputBudgetTokens?: number
}

function isolated(forkFallbackReason?: SubagentForkFallbackReason) {
  return {
    context: {
      effectiveContextMode: 'isolated',
      forkPrefix: [],
      forkPrefixTokens: 0,
      forkFallbackReason
    },
    inheritedWorkspaceObservations: false
  } as const
}

/** Share the settled prefix and its estimates only within one launch batch. */
function createBatchContextPlanner(options: SubagentCoordinatorOptions) {
  const forkBatchMemo = new Map<
    readonly ChatProviderMessage[],
    {
      readonly prefix: ChatProviderMessage[]
      readonly tokens: number
      readonly hasWorkspaceObservations: boolean
      readonly toolNameSet?: ReadonlySet<string>
      readonly digestsByToolset: Map<string, string>
    }
  >()

  return function prepareContext(
    requested: SubagentContextMode,
    modelKey: string | undefined,
    tools: readonly string[]
  ) {
    if (requested !== 'fork') return isolated()
    if (options.allowFork === false) return isolated('fork_disabled')
    if (
      options.parentModelKey !== undefined &&
      modelKey !== undefined &&
      modelKey !== options.parentModelKey
    ) {
      return isolated('heterogeneous_model')
    }
    const fc = options.getForkContext?.()
    if (!fc) return isolated('missing_context')
    if (fc.idleTtlExpired) return isolated('cold_cache')
    if (!hasNonEmptySettledForkPrefix(fc.messages)) return isolated('missing_context')

    let memo = forkBatchMemo.get(fc.messages)
    if (!memo) {
      const settledPrefix = buildSettledForkPrefix(fc.messages)
      memo = {
        prefix: settledPrefix,
        hasWorkspaceObservations: settledPrefix.some(
          (message) =>
            message.role === 'tool' &&
            message.parts.some(
              ({ isError, toolName }) =>
                !isError && (LOCAL_OBSERVATIONS.has(toolName) || toolName === 'ReadToolResult')
            )
        ),
        // The worker measures its active tool declarations when preparing each request.
        tokens: estimatePreparedContextTokens(settledPrefix).estimatedInputTokens,
        toolNameSet: fc.tools ? new Set(fc.tools.map((tool) => tool.name)) : undefined,
        digestsByToolset: new Map<string, string>()
      }
      forkBatchMemo.set(fc.messages, memo)
    }

    const usesParentTools =
      memo.toolNameSet !== undefined && tools.every((name) => memo.toolNameSet?.has(name))
    const canReusePrefix = usesParentTools || fc.tools === undefined
    const sortedToolNames = usesParentTools ? undefined : [...tools].sort()
    const toolsetKey = `${modelKey ?? ''}\0${usesParentTools ? '__fork_tools__' : (sortedToolNames?.join('\0') ?? '')}`
    let digest = memo.digestsByToolset.get(toolsetKey)
    if (digest === undefined) {
      digest =
        canReusePrefix && fc.prefixDigest !== undefined
          ? fc.prefixDigest
          : computeForkPrefixDigest(memo.prefix, { modelKey, toolNames: sortedToolNames })
      memo.digestsByToolset.set(toolsetKey, digest)
    }
    return {
      context: {
        effectiveContextMode: 'fork',
        forkPrefix: memo.prefix,
        forkPrefixTokens: memo.tokens,
        forkPrefixDigest: digest,
        prefixCacheWarm: canReusePrefix && fc.prefixCacheWarm === true,
        forkTools: fc.tools,
        forkSessionId: fc.sessionId,
        forkInputBudgetTokens: fc.inputBudgetTokens
      } satisfies PreparedContext,
      inheritedWorkspaceObservations: memo.hasWorkspaceObservations
    }
  }
}

export { buildSettledForkPrefix, createBatchContextPlanner, type PreparedContext }
