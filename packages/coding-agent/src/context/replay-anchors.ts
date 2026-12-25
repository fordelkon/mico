import { createHash } from 'node:crypto'
import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'

const MAX_INVALIDATED_RESPONSE_IDS = 2_048

const messageDigestCache = new WeakMap<ChatProviderMessage, string>()

function computeMessageDigest(message: ChatProviderMessage): string {
  const cached = messageDigestCache.get(message)
  if (cached !== undefined) return cached
  const normalized =
    message.role === 'assistant' && message.replay !== undefined
      ? {
          role: message.role,
          parts: message.parts,
          providerMetadata: message.providerMetadata
        }
      : message
  const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 24)
  messageDigestCache.set(message, digest)
  return digest
}

function computeToolsDigest(tools: readonly ChatProviderTool[] | undefined): string {
  if (!tools?.length) return ''
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 24)
}

interface ReplayAnchorReconcileMeta {
  readonly toolChoice?: string
  readonly thinkingEffort?: string
  readonly cacheRetention?: string
  readonly stepIndex?: number
  readonly estimatedTokens?: number
}

interface ReplayAnchorReconcileResult {
  readonly hasPreviousStep: boolean
  readonly firstDivergenceIndex: number | null
  readonly toolsDigestChanged: boolean
  readonly strippedMessageIndices: readonly number[]
  readonly prefixCacheStableBlocks: number
  readonly currentDigests: readonly string[]
  readonly previousDigests?: readonly string[]
  readonly previousStepBlockCount: number
  readonly previousToolChoice?: string
  readonly previousThinkingEffort?: string
  readonly previousCacheRetention?: string
  readonly previousStepIndex?: number
  readonly previousEstimatedTokens?: number
  readonly divergenceReason?: string
}

interface PreviousStepSnapshot {
  readonly digests: string[]
  readonly toolsKey: string
  toolChoice?: string
  thinkingEffort?: string
  cacheRetention?: string
  stepIndex?: number
  estimatedTokens?: number
}

interface MutableReplayAnchorReconcileResult {
  hasPreviousStep: boolean
  firstDivergenceIndex: number | null
  toolsDigestChanged: boolean
  strippedMessageIndices: readonly number[]
  prefixCacheStableBlocks: number
  currentDigests: readonly string[]
  previousDigests?: readonly string[]
  previousStepBlockCount: number
  previousToolChoice?: string
  previousThinkingEffort?: string
  previousCacheRetention?: string
  previousStepIndex?: number
  previousEstimatedTokens?: number
  divergenceReason?: string
}

/** Tracks the sent projection across steps. Only mutate outgoing messages, never journal history. */
class ReplayAnchors {
  private previous?: PreviousStepSnapshot
  private readonly invalidated = new Set<string>()

  reconcile(
    messages: ChatProviderMessage[],
    tools: readonly ChatProviderTool[] | undefined,
    hasExternalContext: boolean,
    meta?: ReplayAnchorReconcileMeta
  ): ReplayAnchorReconcileResult {
    const currentToolsKey = computeToolsDigest(tools)
    const currentDigests = messages.map(computeMessageDigest)
    const prev = this.previous
    const prevDigests = prev?.digests
    const prevToolsKey = prev?.toolsKey
    const invalidated = this.invalidated
    const hasPreviousStep = prevDigests !== undefined
    let toolsDigestChanged = false
    let firstDivergence: number | undefined
    let prefixCacheStableBlocks = 0
    const divergenceReasons: string[] = []

    if (prevDigests === undefined) {
      if (hasExternalContext) {
        firstDivergence = 0
      }
    } else if (prevToolsKey !== currentToolsKey) {
      toolsDigestChanged = true
      firstDivergence = 0
      prefixCacheStableBlocks = 0
      divergenceReasons.push('Tool definitions changed')
    } else {
      const overlap = Math.min(currentDigests.length, prevDigests.length)
      for (let i = 0; i < overlap; i += 1) {
        if (currentDigests[i] !== prevDigests[i]) {
          firstDivergence = i
          break
        }
      }
      if (firstDivergence !== undefined) {
        prefixCacheStableBlocks = firstDivergence
        divergenceReasons.push(`Block #${firstDivergence} content changed`)
      } else {
        prefixCacheStableBlocks = overlap
        if (currentDigests.length < prevDigests.length) {
          firstDivergence = currentDigests.length
          divergenceReasons.push('History truncated or compacted')
        }
      }
    }

    if (prev !== undefined && meta !== undefined) {
      if (
        prev.toolChoice !== undefined &&
        meta.toolChoice !== undefined &&
        prev.toolChoice !== meta.toolChoice
      ) {
        divergenceReasons.push(`toolChoice changed (${prev.toolChoice} -> ${meta.toolChoice})`)
      }
      if (
        prev.thinkingEffort !== undefined &&
        meta.thinkingEffort !== undefined &&
        prev.thinkingEffort !== meta.thinkingEffort
      ) {
        divergenceReasons.push(
          `thinkingEffort changed (${prev.thinkingEffort} -> ${meta.thinkingEffort})`
        )
      }
      if (
        prev.cacheRetention !== undefined &&
        meta.cacheRetention !== undefined &&
        prev.cacheRetention !== meta.cacheRetention
      ) {
        divergenceReasons.push(
          `cacheRetention changed (${prev.cacheRetention} -> ${meta.cacheRetention})`
        )
      }
    }

    const strippedMessageIndices: number[] = []
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i]
      if (message.role !== 'assistant' || message.replay?.provider !== 'openai-responses') {
        continue
      }
      const responseId = message.replay.responseId
      if ((firstDivergence !== undefined && i >= firstDivergence) || invalidated.has(responseId)) {
        if (invalidated.size >= MAX_INVALIDATED_RESPONSE_IDS && !invalidated.has(responseId)) {
          const oldest = invalidated.values().next().value
          if (oldest !== undefined) invalidated.delete(oldest)
        }
        invalidated.add(responseId)
        strippedMessageIndices.push(i)
        const { replay: _replay, ...explicit } = message
        messages[i] = explicit
      }
    }

    const nextSnapshot: PreviousStepSnapshot = {
      digests: currentDigests,
      toolsKey: currentToolsKey
    }
    if (meta?.toolChoice !== undefined) nextSnapshot.toolChoice = meta.toolChoice
    if (meta?.thinkingEffort !== undefined) nextSnapshot.thinkingEffort = meta.thinkingEffort
    if (meta?.cacheRetention !== undefined) nextSnapshot.cacheRetention = meta.cacheRetention
    if (meta?.stepIndex !== undefined) nextSnapshot.stepIndex = meta.stepIndex
    if (meta?.estimatedTokens !== undefined) nextSnapshot.estimatedTokens = meta.estimatedTokens
    this.previous = nextSnapshot

    const result: MutableReplayAnchorReconcileResult = {
      hasPreviousStep,
      firstDivergenceIndex: hasPreviousStep ? (firstDivergence ?? null) : null,
      toolsDigestChanged,
      strippedMessageIndices,
      prefixCacheStableBlocks,
      currentDigests,
      previousStepBlockCount: prevDigests?.length ?? 0
    }
    if (prevDigests !== undefined) result.previousDigests = prevDigests
    if (prev?.toolChoice !== undefined) result.previousToolChoice = prev.toolChoice
    if (prev?.thinkingEffort !== undefined) result.previousThinkingEffort = prev.thinkingEffort
    if (prev?.cacheRetention !== undefined) result.previousCacheRetention = prev.cacheRetention
    if (prev?.stepIndex !== undefined) result.previousStepIndex = prev.stepIndex
    if (prev?.estimatedTokens !== undefined) result.previousEstimatedTokens = prev.estimatedTokens
    if (divergenceReasons.length > 0) result.divergenceReason = divergenceReasons.join('; ')
    return result
  }
}

export { computeMessageDigest, ReplayAnchors }
export type { ReplayAnchorReconcileMeta, ReplayAnchorReconcileResult }
