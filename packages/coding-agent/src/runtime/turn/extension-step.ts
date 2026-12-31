import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'

interface ExtensionStepDiff {
  readonly stepBoundary?: number
  readonly extensionPrefixMessages?: ChatProviderMessage[]
  readonly extensionInjectedMessages?: ReadonlySet<ChatProviderMessage>
}

interface ThinkingEffortOverrideInput {
  readonly original: ThinkingSelection
  readonly overridden: ThinkingSelection | undefined
  readonly source?: string
  readonly reason?: string
}

function collectTailToolCallIds(messages: readonly ChatProviderMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type === 'tool-call') ids.add(part.toolCallId)
      }
    } else if (message.role === 'tool') {
      for (const part of message.parts) ids.add(part.toolCallId)
    }
  }
  return ids
}

function messageHasToolCallId(message: ChatProviderMessage, ids: ReadonlySet<string>): boolean {
  if (message.role === 'assistant') {
    return message.parts.some((part) => part.type === 'tool-call' && ids.has(part.toolCallId))
  }
  if (message.role === 'tool') {
    return message.parts.some((part) => ids.has(part.toolCallId))
  }
  return false
}

/**
 * Recomputes the workspace-guidance splice boundary after extension hooks transform
 * conversation messages, ensuring guidance never lands after current-turn tool exchanges.
 */
function resolveTransformedBoundary(
  originalHistory: readonly ChatProviderMessage[],
  baseBoundary: number,
  transformedHistory: readonly ChatProviderMessage[]
): number {
  const clampedBase = Math.max(0, Math.min(baseBoundary, originalHistory.length))
  const tail = originalHistory.slice(clampedBase)
  if (tail.length === 0) return transformedHistory.length

  const tailRefs = new Set(tail)
  const refIndex = transformedHistory.findIndex((message) => tailRefs.has(message))
  if (refIndex !== -1) return refIndex

  const tailToolCallIds = collectTailToolCallIds(tail)
  if (tailToolCallIds.size > 0) {
    const idIndex = transformedHistory.findIndex((message) =>
      messageHasToolCallId(message, tailToolCallIds)
    )
    if (idIndex !== -1) return idIndex
  }

  const firstTailSerialized = JSON.stringify(tail[0])
  const contentIndex = transformedHistory.findIndex(
    (message) => JSON.stringify(message) === firstTailSerialized
  )
  if (contentIndex !== -1) return contentIndex

  let trailingStart = transformedHistory.length
  while (
    trailingStart > 0 &&
    (transformedHistory[trailingStart - 1].role === 'tool' ||
      transformedHistory[trailingStart - 1].role === 'assistant')
  ) {
    trailingStart -= 1
  }
  return trailingStart
}

function extractExtensionPrefixMessages(
  originalHistory: readonly ChatProviderMessage[],
  transformedHistory: readonly ChatProviderMessage[]
): ChatProviderMessage[] {
  if (originalHistory.length === 0 || transformedHistory.length <= originalHistory.length) {
    return []
  }
  const firstOriginal = originalHistory[0]
  let firstOriginalJson: string | undefined
  const matchesFirstOriginal = (msg: ChatProviderMessage): boolean => {
    if (msg === firstOriginal) return true
    if (firstOriginalJson === undefined) {
      firstOriginalJson = JSON.stringify(firstOriginal)
    }
    return JSON.stringify(msg) === firstOriginalJson
  }
  const candidatePrefixLen = transformedHistory.length - originalHistory.length
  const candidateMsg = transformedHistory[candidatePrefixLen]
  if (matchesFirstOriginal(candidateMsg)) {
    return structuredClone(transformedHistory.slice(0, candidatePrefixLen))
  }
  const matchIndex = transformedHistory.findIndex(matchesFirstOriginal)
  if (matchIndex > 0) {
    return structuredClone(transformedHistory.slice(0, matchIndex))
  }
  return []
}

/**
 * Computes boundary, prepended prefix, and injected message diagnostics for an extension
 * history transformation. Fast-paths to `{}` with zero allocations when all message
 * references are unchanged.
 */
function diffExtensionTransform(
  originalHistory: readonly ChatProviderMessage[],
  baseBoundary: number,
  transformedHistory: readonly ChatProviderMessage[]
): ExtensionStepDiff {
  if (
    transformedHistory.length === originalHistory.length &&
    transformedHistory.every((msg, idx) => msg === originalHistory[idx])
  ) {
    return {}
  }

  const stepBoundary = resolveTransformedBoundary(originalHistory, baseBoundary, transformedHistory)
  const extensionPrefixMessages = extractExtensionPrefixMessages(
    originalHistory,
    transformedHistory
  )
  const originalSet = new Set(originalHistory)
  const extensionInjectedMessages = new Set<ChatProviderMessage>()
  for (const msg of transformedHistory) {
    if (!originalSet.has(msg)) {
      extensionInjectedMessages.add(msg)
    }
  }

  const hasPrefix = extensionPrefixMessages.length > 0
  const hasInjected = extensionInjectedMessages.size > 0
  if (hasPrefix && hasInjected) {
    return { stepBoundary, extensionPrefixMessages, extensionInjectedMessages }
  }
  if (hasPrefix) {
    return { stepBoundary, extensionPrefixMessages }
  }
  if (hasInjected) {
    return { stepBoundary, extensionInjectedMessages }
  }
  return { stepBoundary }
}

/** Formats a diagnostic reason when an extension hook overrides step thinking effort. */
function formatThinkingEffortOverrideReason(
  input: ThinkingEffortOverrideInput
): string | undefined {
  if (input.overridden === undefined || input.overridden === input.original) {
    return undefined
  }
  const trimmedReason = input.reason?.trim()
  if (trimmedReason) {
    return trimmedReason
  }
  const trimmedSource = input.source?.trim()
  if (trimmedSource) {
    return `Overridden by ${trimmedSource} extension (${input.original} -> ${input.overridden})`
  }
  return `Overridden by beforeModelStep extension hook (${input.original} -> ${input.overridden})`
}

export type { ExtensionStepDiff, ThinkingEffortOverrideInput }
export { diffExtensionTransform, formatThinkingEffortOverrideReason, resolveTransformedBoundary }
