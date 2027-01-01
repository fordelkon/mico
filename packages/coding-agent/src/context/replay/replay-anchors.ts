import { createHash } from 'node:crypto'
import type {
  ChatProviderMessage,
  ChatProviderTool,
  ChatProviderToolResultPart
} from '@mico/ai-providers'
import { createToolArrayCache } from '../budget/tool-array-cache'

const MAX_INVALIDATED_RESPONSE_IDS = 2_048

interface CachedSingleToolMessageDigest {
  readonly toolCallId: string
  readonly toolName: string
  readonly output: string
  readonly isError: boolean | undefined
  readonly digest: string
}

interface CachedMultiToolMessageDigest {
  readonly partsSnapshot: readonly ChatProviderToolResultPart[]
  readonly outputsSnapshot: readonly string[]
  readonly digest: string
}

const messageDigestCache = new WeakMap<ChatProviderMessage, string>()
const singleToolMessageDigestCache = new WeakMap<
  ChatProviderToolResultPart,
  CachedSingleToolMessageDigest
>()
const multiToolMessageDigestCache = new WeakMap<
  ChatProviderToolResultPart,
  CachedMultiToolMessageDigest
>()
const toolsDigestCache = createToolArrayCache<string>()
const singleToolJsonCache = new WeakMap<
  ChatProviderTool,
  {
    readonly name: string
    readonly description: string
    readonly inputSchema: ChatProviderTool['inputSchema']
    readonly json: string
  }
>()

function isPlainToolMessage(
  message: Extract<ChatProviderMessage, { readonly role: 'tool' }>
): boolean {
  if (message.providerMetadata !== undefined) return false
  const keys = Object.keys(message)
  return keys.length === 2 && keys.includes('role') && keys.includes('parts')
}

function computeToolMessageDigest(
  message: Extract<ChatProviderMessage, { readonly role: 'tool' }>
): string {
  if (isPlainToolMessage(message) && message.parts.length === 1) {
    const part = message.parts[0]
    const cached = singleToolMessageDigestCache.get(part)
    if (
      cached !== undefined &&
      cached.toolCallId === part.toolCallId &&
      cached.toolName === part.toolName &&
      cached.output === part.output &&
      cached.isError === part.isError
    ) {
      return cached.digest
    }
    const digest = createHash('sha256').update(JSON.stringify(message)).digest('hex').slice(0, 24)
    singleToolMessageDigestCache.set(part, {
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      output: part.output,
      isError: part.isError,
      digest
    })
    return digest
  }
  if (isPlainToolMessage(message) && message.parts.length > 1) {
    const firstPart = message.parts[0]
    const cached = multiToolMessageDigestCache.get(firstPart)
    if (
      cached !== undefined &&
      cached.partsSnapshot.length === message.parts.length &&
      cached.partsSnapshot.every(
        (part, idx) =>
          part === message.parts[idx] && cached.outputsSnapshot[idx] === message.parts[idx].output
      )
    ) {
      return cached.digest
    }
    const digest = createHash('sha256').update(JSON.stringify(message)).digest('hex').slice(0, 24)
    multiToolMessageDigestCache.set(firstPart, {
      partsSnapshot: [...message.parts],
      outputsSnapshot: message.parts.map((part) => part.output),
      digest
    })
    return digest
  }
  return createHash('sha256').update(JSON.stringify(message)).digest('hex').slice(0, 24)
}

function computeMessageDigest(message: ChatProviderMessage): string {
  if (message.role === 'tool') {
    return computeToolMessageDigest(message)
  }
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

function serializeSingleTool(tool: ChatProviderTool): string {
  if (Object.keys(tool).length === 3) {
    const cached = singleToolJsonCache.get(tool)
    if (
      cached !== undefined &&
      cached.name === tool.name &&
      cached.description === tool.description &&
      cached.inputSchema === tool.inputSchema
    ) {
      return cached.json
    }
    const json = JSON.stringify(tool)
    singleToolJsonCache.set(tool, {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      json
    })
    return json
  }
  return JSON.stringify(tool)
}

function computeToolsDigest(tools: readonly ChatProviderTool[] | undefined): string {
  if (!tools?.length) return ''
  return toolsDigestCache.getOrCompute(tools, (snapshot) => {
    const serialized = `[${snapshot.map(serializeSingleTool).join(',')}]`
    return createHash('sha256').update(serialized).digest('hex').slice(0, 24)
  })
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

interface StripOpenAIResponsesAnchorsOptions {
  readonly anchors?: ReplayAnchors
  readonly fromIndex?: number
  readonly onStripped?: (index: number) => void
}

/**
 * Strips OpenAI Responses continuation anchors at or after `fromIndex` (or any
 * anchor whose `responseId` was already invalidated), invalidating each stripped
 * `responseId` in `anchors` and returning the stripped message indices.
 */
function stripOpenAIResponsesAnchors(
  messages: ChatProviderMessage[],
  options: StripOpenAIResponsesAnchorsOptions
): number[] {
  const { anchors, fromIndex, onStripped } = options
  const strippedMessageIndices: number[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    if (message.role !== 'assistant' || message.replay?.provider !== 'openai-responses') {
      continue
    }
    const responseId = message.replay.responseId
    if ((fromIndex !== undefined && i >= fromIndex) || anchors?.isInvalidated(responseId)) {
      anchors?.invalidate(responseId)
      strippedMessageIndices.push(i)
      onStripped?.(i)
      const { replay: _replay, ...explicit } = message
      messages[i] = explicit
    }
  }
  return strippedMessageIndices
}

/** Tracks the sent projection across steps. Only mutate outgoing messages, never journal history. */
class ReplayAnchors {
  private previous?: PreviousStepSnapshot
  private readonly invalidated = new Set<string>()

  /** Permanently invalidates an OpenAI Responses anchor ID in the bounded FIFO set. */
  invalidate(responseId: string): void {
    if (!responseId || this.invalidated.has(responseId)) return
    if (this.invalidated.size >= MAX_INVALIDATED_RESPONSE_IDS) {
      const oldest = this.invalidated.values().next().value
      if (oldest !== undefined) this.invalidated.delete(oldest)
    }
    this.invalidated.add(responseId)
  }

  /** Returns `true` when `responseId` has been invalidated across prior steps or mutations. */
  isInvalidated(responseId: string): boolean {
    return this.invalidated.has(responseId)
  }

  /** Clears both previous step digests and all invalidated response IDs. */
  clear(): void {
    this.previous = undefined
    this.invalidated.clear()
  }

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

    const strippedMessageIndices = stripOpenAIResponsesAnchors(messages, {
      anchors: this,
      fromIndex: firstDivergence
    })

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

export { computeMessageDigest, ReplayAnchors, stripOpenAIResponsesAnchors }
export type {
  ReplayAnchorReconcileMeta,
  ReplayAnchorReconcileResult,
  StripOpenAIResponsesAnchorsOptions
}
