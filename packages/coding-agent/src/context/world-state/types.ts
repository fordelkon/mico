import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  ContextProjectionBucket,
  ContextProjectionRing,
  ContextProjectionSourceKind
} from '@mico/protocol'

/**
 * Placement tier governing where a declarative world-state section is emitted
 * relative to the KV-cache-stable prompt prefix:
 * - `'prefix'`: Ring-1 static prefix anchor emitted once per baseline generation;
 *   frozen after initial capture until compaction resets the baseline.
 * - `'standalone'`: Emitted as its own attributed message whenever its snapshot
 *   changes relative to the baseline.
 * - `'mergeable'`: Eligible to coalesce with sibling mergeable diffs into a
 *   single compact incremental update message.
 */
type WorldStatePlacement = 'prefix' | 'standalone' | 'mergeable'

interface WorldStateUpdate {
  readonly sectionId: string
  readonly placement: WorldStatePlacement
  readonly text: string
  readonly ring?: ContextProjectionRing
  readonly source?: ContextProjectionSourceKind
  readonly bucket?: ContextProjectionBucket
  readonly label?: string
  readonly detail?: string
}

interface WorldStateSection<TSnapshot> {
  readonly id: string
  readonly placement: WorldStatePlacement
  readonly ring?: ContextProjectionRing
  readonly source?: ContextProjectionSourceKind
  readonly bucket?: ContextProjectionBucket
  readonly label?: string
  readonly detail?: string
  snapshot(): TSnapshot
  /**
   * Renders the incremental diff from `prev` (`undefined` on initial capture or
   * immediately after a compaction baseline reset) to `next`. Return `null` when
   * no update should be emitted.
   */
  renderDiff(prev: TSnapshot | undefined, next: TSnapshot): string | null
  /** Optional structural equality predicate to short-circuit unchanged snapshots. */
  isEqual?(prev: TSnapshot, next: TSnapshot): boolean
}

interface WorldStateSplitUpdates {
  readonly prefixUpdates: readonly WorldStateUpdate[]
  readonly dynamicUpdates: readonly WorldStateUpdate[]
  readonly standaloneUpdates: readonly WorldStateUpdate[]
  readonly mergeableUpdates: readonly WorldStateUpdate[]
}

interface WorldStateBaselineEntry {
  readonly sectionId: string
  readonly placement: WorldStatePlacement
  readonly revision: number
  readonly frozenPrefix: boolean
}

interface WorldStateEmitResult extends WorldStateSplitUpdates {
  readonly allUpdates: readonly WorldStateUpdate[]
  readonly hasChanges: boolean
  readonly suppressedPrefixChanges: readonly string[]
  readonly mergedText?: string
  readonly messages: readonly ChatProviderMessage[]
}

export type {
  WorldStateBaselineEntry,
  WorldStateEmitResult,
  WorldStatePlacement,
  WorldStateSection,
  WorldStateSplitUpdates,
  WorldStateUpdate
}
