import {
  type CodeModeEditPlanLookupResult,
  type CodeModeEditPlanStoreOptions,
  type CodeModePlannedEdit,
  DEFAULT_EDIT_PLAN_TTL_MS,
  DEFAULT_MAX_STORED_EDIT_PLANS
} from './types'

function normalizePlanHash(planHash: string): string {
  return planHash.trim().toLowerCase()
}

/**
 * Bounded session-scoped in-memory store for PTC edit plans.
 * Enforces LRU eviction, TTL expiration, concurrent-apply reservation, and strict single-use
 * consumption so each approved `planHash` can commit at most once.
 */
class CodeModeEditPlanStore {
  readonly #plans = new Map<string, CodeModePlannedEdit>()
  readonly #consumed = new Map<string, number>()
  readonly #inFlight = new Set<string>()
  readonly #maxPlans: number
  readonly #maxConsumedHistory: number
  readonly #ttlMs: number
  readonly #now: () => number

  constructor(options: CodeModeEditPlanStoreOptions = {}) {
    this.#maxPlans = Math.max(1, Math.floor(options.maxPlans ?? DEFAULT_MAX_STORED_EDIT_PLANS))
    this.#maxConsumedHistory = Math.max(64, this.#maxPlans * 4)
    this.#ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_EDIT_PLAN_TTL_MS))
    this.#now = options.now ?? Date.now
  }

  get size(): number {
    return this.#plans.size
  }

  get maxPlans(): number {
    return this.#maxPlans
  }

  get ttlMs(): number {
    return this.#ttlMs
  }

  now(): number {
    return this.#now()
  }

  isExpired(plan: CodeModePlannedEdit): boolean {
    return this.#now() >= plan.expiresAt
  }

  save(plan: CodeModePlannedEdit): void {
    const key = normalizePlanHash(plan.planHash)
    // A freshly planned diff re-authorizes that hash even if an earlier identical plan ran.
    this.#consumed.delete(key)
    if (this.#plans.has(key)) {
      this.#plans.delete(key)
    }
    this.#plans.set(key, plan)
    while (this.#plans.size > this.#maxPlans) {
      const oldestKey = this.#plans.keys().next().value
      if (oldestKey === undefined) break
      if (this.#inFlight.has(oldestKey)) {
        // Keep in-flight plan resident and evict the oldest non-in-flight entry instead.
        let evicted = false
        for (const candidateKey of this.#plans.keys()) {
          if (!this.#inFlight.has(candidateKey)) {
            this.#plans.delete(candidateKey)
            evicted = true
            break
          }
        }
        if (!evicted) break
      } else {
        this.#plans.delete(oldestKey)
      }
    }
  }

  inspect(planHash: string): CodeModeEditPlanLookupResult {
    const key = normalizePlanHash(planHash)
    if (this.#inFlight.has(key)) {
      return { status: 'applying' }
    }
    const consumedAt = this.#consumed.get(key)
    if (consumedAt !== undefined) {
      return { status: 'consumed', consumedAt }
    }
    const plan = this.#plans.get(key)
    if (plan === undefined) {
      return { status: 'missing' }
    }
    if (this.isExpired(plan)) {
      this.#plans.delete(key)
      return { status: 'expired', expiredAt: plan.expiresAt }
    }
    // Refresh recency so actively inspected plans stay resident under LRU eviction.
    this.#plans.delete(key)
    this.#plans.set(key, plan)
    return { status: 'ready', plan }
  }

  get(planHash: string): CodeModePlannedEdit | undefined {
    const lookup = this.inspect(planHash)
    return lookup.status === 'ready' ? lookup.plan : undefined
  }

  beginApply(planHash: string): CodeModeEditPlanLookupResult {
    const lookup = this.inspect(planHash)
    if (lookup.status !== 'ready') return lookup
    this.#inFlight.add(normalizePlanHash(planHash))
    return lookup
  }

  cancelApply(planHash: string): void {
    this.#inFlight.delete(normalizePlanHash(planHash))
  }

  markConsumed(planHash: string): boolean {
    const key = normalizePlanHash(planHash)
    this.#inFlight.delete(key)
    const existed = this.#plans.delete(key)
    if (this.#consumed.has(key)) {
      this.#consumed.delete(key)
    }
    this.#consumed.set(key, this.#now())
    while (this.#consumed.size > this.#maxConsumedHistory) {
      const oldest = this.#consumed.keys().next().value
      if (oldest === undefined) break
      this.#consumed.delete(oldest)
    }
    return existed
  }

  delete(planHash: string): boolean {
    const key = normalizePlanHash(planHash)
    this.#inFlight.delete(key)
    this.#consumed.delete(key)
    return this.#plans.delete(key)
  }

  clear(): void {
    this.#plans.clear()
    this.#consumed.clear()
    this.#inFlight.clear()
  }
}

export { CodeModeEditPlanStore, normalizePlanHash }
