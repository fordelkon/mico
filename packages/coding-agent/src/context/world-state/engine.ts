import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  WorldStateBaselineEntry,
  WorldStateEmitResult,
  WorldStatePlacement,
  WorldStateSection,
  WorldStateSplitUpdates,
  WorldStateUpdate
} from './types'

type SectionEvaluationOutcome =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'suppressed_prefix' }
  | { readonly kind: 'update'; readonly update: WorldStateUpdate }

interface RegisteredSectionSlot {
  readonly id: string
  readonly placement: WorldStatePlacement
  readonly evaluate: () => SectionEvaluationOutcome
  readonly resetBaseline: () => void
  readonly getBaselineEntry: () => WorldStateBaselineEntry
  readonly hasBaseline: () => boolean
  readonly isPrefixFrozen: () => boolean
}

function createSectionSlot<TSnapshot>(
  section: WorldStateSection<TSnapshot>
): RegisteredSectionSlot {
  let hasRecordedBaseline = false
  let baselineSnapshot: TSnapshot | undefined
  let revision = 0
  let frozenPrefix = false

  const evaluate = (): SectionEvaluationOutcome => {
    const next = section.snapshot()

    if (hasRecordedBaseline && baselineSnapshot !== undefined) {
      const unchanged = section.isEqual
        ? section.isEqual(baselineSnapshot, next)
        : Object.is(baselineSnapshot, next)
      if (unchanged) {
        return { kind: 'unchanged' }
      }
    }

    const prev = hasRecordedBaseline ? baselineSnapshot : undefined
    const rendered = section.renderDiff(prev, next)
    const hasEmittableText = rendered !== null && rendered.trim().length > 0

    // Prefix stability invariant: once a `'prefix'` section has been anchored in
    // the current baseline generation, mid-session mutations must never rewrite
    // Token 0..prefixEnd. Suppress drift until compaction resets the baseline.
    if (section.placement === 'prefix' && frozenPrefix) {
      return hasEmittableText ? { kind: 'suppressed_prefix' } : { kind: 'unchanged' }
    }

    baselineSnapshot = next
    hasRecordedBaseline = true
    if (section.placement === 'prefix') {
      frozenPrefix = true
    }

    if (!hasEmittableText) {
      return { kind: 'unchanged' }
    }

    revision += 1
    const update: WorldStateUpdate = {
      sectionId: section.id,
      placement: section.placement,
      text: rendered
    }
    if (section.ring !== undefined) {
      return {
        kind: 'update',
        update: {
          ...update,
          ring: section.ring,
          source: section.source,
          bucket: section.bucket,
          label: section.label,
          detail: section.detail
        }
      }
    }
    return {
      kind: 'update',
      update: {
        ...update,
        source: section.source,
        bucket: section.bucket,
        label: section.label,
        detail: section.detail
      }
    }
  }

  const resetBaseline = (): void => {
    hasRecordedBaseline = false
    baselineSnapshot = undefined
    frozenPrefix = false
  }

  const getBaselineEntry = (): WorldStateBaselineEntry => ({
    sectionId: section.id,
    placement: section.placement,
    revision,
    frozenPrefix
  })

  return {
    id: section.id,
    placement: section.placement,
    evaluate,
    resetBaseline,
    getBaselineEntry,
    hasBaseline: () => hasRecordedBaseline,
    isPrefixFrozen: () => frozenPrefix
  }
}

/**
 * Partitions world-state updates into Ring-1 `'prefix'` anchors vs dynamic
 * (`'standalone'` and `'mergeable'`) updates while preserving section registration order.
 */
function splitPrefixUpdates(updates: readonly WorldStateUpdate[]): WorldStateSplitUpdates {
  const prefixUpdates: WorldStateUpdate[] = []
  const dynamicUpdates: WorldStateUpdate[] = []
  const standaloneUpdates: WorldStateUpdate[] = []
  const mergeableUpdates: WorldStateUpdate[] = []

  for (const update of updates) {
    if (update.placement === 'prefix') {
      prefixUpdates.push(update)
      continue
    }
    dynamicUpdates.push(update)
    if (update.placement === 'standalone') {
      standaloneUpdates.push(update)
    } else {
      mergeableUpdates.push(update)
    }
  }

  return {
    prefixUpdates,
    dynamicUpdates,
    standaloneUpdates,
    mergeableUpdates
  }
}

/**
 * Coalesces `'mergeable'` world-state updates into one compact text payload so
 * multiple small state deltas do not inflate message turn count.
 */
function mergeWorldStateUpdates(
  updates: readonly WorldStateUpdate[],
  separator = '\n\n'
): string | undefined {
  const nonEmpty = updates.map((update) => update.text.trim()).filter((text) => text.length > 0)
  if (nonEmpty.length === 0) return undefined
  return nonEmpty.join(separator)
}

function buildWorldStateMessages(
  split: WorldStateSplitUpdates,
  mergedText?: string
): ChatProviderMessage[] {
  const messages: ChatProviderMessage[] = []
  for (const update of split.prefixUpdates) {
    messages.push({ role: 'user', parts: [{ type: 'text', text: update.text }] })
  }
  for (const update of split.standaloneUpdates) {
    messages.push({ role: 'user', parts: [{ type: 'text', text: update.text }] })
  }
  if (mergedText !== undefined && mergedText.length > 0) {
    messages.push({ role: 'user', parts: [{ type: 'text', text: mergedText }] })
  }
  return messages
}

/**
 * Declarative Codex-inspired world-state engine managing per-section baselines,
 * KV-cache prefix stability (`splitPrefixUpdates`), incremental diff emission,
 * mergeable delta coalescing, and compaction baseline resets.
 */
class WorldStateEngine {
  private readonly sections = new Map<string, RegisteredSectionSlot>()
  private readonly baseline = new Map<string, WorldStateBaselineEntry>()
  private generation = 0

  register<TSnapshot>(section: WorldStateSection<TSnapshot>): this {
    if (this.sections.has(section.id)) {
      throw new Error(`WorldStateSection "${section.id}" is already registered.`)
    }
    this.sections.set(section.id, createSectionSlot(section))
    return this
  }

  unregister(sectionId: string): boolean {
    const removed = this.sections.delete(sectionId)
    this.baseline.delete(sectionId)
    return removed
  }

  hasSection(sectionId: string): boolean {
    return this.sections.has(sectionId)
  }

  getSectionIds(): readonly string[] {
    return [...this.sections.keys()]
  }

  /** Read-only view of the active per-section world-state baseline metadata. */
  get worldStateBaseline(): ReadonlyMap<string, WorldStateBaselineEntry> {
    return this.baseline
  }

  /** Monotonic counter incremented each time compaction resets the baseline. */
  get compactionGeneration(): number {
    return this.generation
  }

  isPrefixFrozen(sectionId: string): boolean {
    return this.sections.get(sectionId)?.isPrefixFrozen() ?? false
  }

  /**
   * Captures current snapshots for all registered sections, computes incremental
   * diffs against `worldStateBaseline`, suppresses mid-session prefix drift, and
   * partitions emitted updates into prefix vs standalone/mergeable channels.
   */
  emit(): WorldStateEmitResult {
    const allUpdates: WorldStateUpdate[] = []
    const suppressedPrefixChanges: string[] = []

    for (const slot of this.sections.values()) {
      const outcome = slot.evaluate()
      if (outcome.kind === 'update') {
        allUpdates.push(outcome.update)
      } else if (outcome.kind === 'suppressed_prefix') {
        suppressedPrefixChanges.push(slot.id)
      }
      if (slot.hasBaseline()) {
        this.baseline.set(slot.id, slot.getBaselineEntry())
      }
    }

    const split = splitPrefixUpdates(allUpdates)
    const mergedText = mergeWorldStateUpdates(split.mergeableUpdates)
    const messages = buildWorldStateMessages(split, mergedText)

    return {
      ...split,
      allUpdates,
      hasChanges: allUpdates.length > 0,
      suppressedPrefixChanges,
      mergedText,
      messages
    }
  }

  /**
   * Resets all section baselines and unfreezes `'prefix'` sections after a
   * compaction boundary so the next `emit()` re-anchors fresh Ring-1 prefix state
   * and re-emits baseline diffs from `prev = undefined`.
   */
  resetBaseline(): void {
    this.generation += 1
    this.baseline.clear()
    for (const slot of this.sections.values()) {
      slot.resetBaseline()
    }
  }
}

export { buildWorldStateMessages, mergeWorldStateUpdates, splitPrefixUpdates, WorldStateEngine }
