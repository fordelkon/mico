import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import { resolveTransformedBoundary } from './context'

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
export { diffExtensionTransform, formatThinkingEffortOverrideReason }
