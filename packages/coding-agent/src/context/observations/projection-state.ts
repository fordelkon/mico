import type { ChatProviderToolResultPart } from '@mico/ai-providers'
import { ObservationEvidenceStore } from './observation-store'

const MAX_PROJECTION_ENTRIES = 2_048

/**
 * 2-turn hot window (NVlabs/SoL-Pi ObservationPack): medium-to-large read-only
 * observations (10 KiB < size <= 32 KiB) stay at full ingest size for the latest
 * 2 model requests / tool batches before becoming first-priority eviction candidates
 * during idle-TTL sweeps or sawtooth pressure.
 */
const HOT_WINDOW_STEPS = 2
const HOT_OBSERVATION_MIN_BYTES = 10 * 1024

type BudgetLatchKind = 'duplicate' | 'idle_ttl' | 'sawtooth_p1' | 'sawtooth_p2' | 'eviction'

const BUDGET_LATCH_KIND_PRIORITY = {
  duplicate: 1,
  eviction: 2,
  idle_ttl: 3,
  sawtooth_p1: 4,
  sawtooth_p2: 5
} as const satisfies Record<BudgetLatchKind, number>

interface BudgetLatch {
  readonly budget: number
  readonly kind: BudgetLatchKind
}

/** Each kind of projection decision has an independent FIFO limit. */
function makeRoomForNewKey(entries: Map<string, unknown> | Set<string>): void {
  if (entries.size < MAX_PROJECTION_ENTRIES) return
  const oldest = entries.keys().next().value
  if (oldest !== undefined) entries.delete(oldest)
}

/** Adds per-occurrence projection decisions to the turn's recoverable evidence. */
class TurnObservations extends ObservationEvidenceStore {
  #latchedBudgets = new Map<string, BudgetLatch>()
  #latchedSnips = new Map<string, string>()
  #archivedWrites = new Set<string>()
  #appliedFoldKeys = new Set<string>()
  #firstSeenSteps = new Map<string, number>()

  /** Copy only bounded projection metadata. Candidate histories derive handles
   * from their own parts and must never publish artifacts to the session store. */
  forkForEstimate(): TurnObservations {
    const preview = new TurnObservations()
    preview.#latchedBudgets = new Map(this.#latchedBudgets)
    preview.#latchedSnips = new Map(this.#latchedSnips)
    preview.#archivedWrites = new Set(this.#archivedWrites)
    preview.#appliedFoldKeys = new Set(this.#appliedFoldKeys)
    preview.#firstSeenSteps = new Map(this.#firstSeenSteps)
    return preview
  }

  /**
   * Records the earliest model step index at which an observation appeared so
   * hot-window age (`currentStep - firstSeenStep`) remains monotonic across clones.
   */
  recordFirstSeenStep(
    result: ChatProviderToolResultPart,
    stepIndex: number,
    occurrence = 0
  ): number {
    const key = this.#latchKey(result, occurrence)
    const existing = this.#firstSeenSteps.get(key)
    if (existing !== undefined) return existing
    makeRoomForNewKey(this.#firstSeenSteps)
    this.#firstSeenSteps.set(key, stepIndex)
    return stepIndex
  }

  /** Monotonic byte ceiling keyed by deterministic identity so clones and replays never re-inflate. */
  latchBudget(
    result: ChatProviderToolResultPart,
    budget: number,
    occurrence = 0,
    kind: BudgetLatchKind = 'eviction'
  ): void {
    const key = this.#latchKey(result, occurrence)
    const existing = this.#latchedBudgets.get(key)
    if (
      existing === undefined ||
      budget < existing.budget ||
      (budget === existing.budget &&
        BUDGET_LATCH_KIND_PRIORITY[kind] > BUDGET_LATCH_KIND_PRIORITY[existing.kind])
    ) {
      if (existing === undefined) makeRoomForNewKey(this.#latchedBudgets)
      this.#latchedBudgets.set(key, { budget, kind })
    }
  }

  getLatchedBudget(result: ChatProviderToolResultPart, occurrence = 0): number | undefined {
    return this.getLatchedBudgetEntry(result, occurrence)?.budget
  }

  getLatchedBudgetEntry(
    result: ChatProviderToolResultPart,
    occurrence = 0
  ): BudgetLatch | undefined {
    return this.#latchedBudgets.get(this.#latchKey(result, occurrence))
  }

  /** Monotonically latches a zero-LLM snip receipt so superseded reads never re-inflate. */
  latchSnip(result: ChatProviderToolResultPart, receipt: string, occurrence = 0): void {
    const key = this.#latchKey(result, occurrence)
    if (this.#latchedSnips.has(key)) return
    makeRoomForNewKey(this.#latchedSnips)
    this.#latchedSnips.set(key, receipt)
  }

  getLatchedSnip(result: ChatProviderToolResultPart, occurrence = 0): string | undefined {
    return this.#latchedSnips.get(this.#latchKey(result, occurrence))
  }

  /** Returns `true` when at least one Write/Edit archival latch is active. */
  hasArchivedWrites(): boolean {
    return this.#archivedWrites.size > 0
  }

  /** Monotonically latches an archived Write/Edit `(toolCallId, handle)` pair. */
  latchArchivedWrite(toolCallId: string, handle: string): void {
    const key = `${toolCallId}:${handle}`
    if (this.#archivedWrites.has(key)) return
    makeRoomForNewKey(this.#archivedWrites)
    this.#archivedWrites.add(key)
  }

  isWriteArchived(toolCallId: string, handle: string): boolean {
    return this.#archivedWrites.has(`${toolCallId}:${handle}`)
  }

  /** Records first-time fold application so only new folds invalidate OpenAI Responses anchors. */
  markFoldApplied(spanKey: string): boolean {
    if (this.#appliedFoldKeys.has(spanKey)) return false
    makeRoomForNewKey(this.#appliedFoldKeys)
    this.#appliedFoldKeys.add(spanKey)
    return true
  }

  /** Clears a previously applied fold key so an updated fold re-triggers anchor invalidation and projection tracing. */
  unmarkFoldApplied(spanKey: string): void {
    this.#appliedFoldKeys.delete(spanKey)
  }

  clear(): void {
    this.#clearProjection()
    this.clearEvidence()
  }

  pruneRetaining(
    handles: ReadonlySet<string>,
    maxRetained?: number,
    checkpointId?: string
  ): number {
    this.#clearProjection()
    return this.retainEvidence(handles, maxRetained, checkpointId)
  }

  #clearProjection(): void {
    this.#latchedBudgets.clear()
    this.#latchedSnips.clear()
    this.#archivedWrites.clear()
    this.#appliedFoldKeys.clear()
    this.#firstSeenSteps.clear()
  }

  #latchKey(result: ChatProviderToolResultPart, occurrence: number): string {
    const base = this.identityKey(result)
    return occurrence > 0 ? `${base}#${occurrence}` : base
  }
}

export { HOT_OBSERVATION_MIN_BYTES, HOT_WINDOW_STEPS, TurnObservations }
export type { BudgetLatch, BudgetLatchKind }
