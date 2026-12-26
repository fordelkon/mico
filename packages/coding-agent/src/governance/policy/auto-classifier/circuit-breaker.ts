const DEFAULT_CIRCUIT_BREAKER_LIMITS = {
  maxConsecutiveDenials: 3,
  maxWindowDenials: 10,
  windowSize: 50,
  maxTotalDenials: 20
} as const

type AutoClassifierCircuitBreakerOptions = {
  readonly maxConsecutiveDenials?: number
  readonly maxWindowDenials?: number
  readonly windowSize?: number
  readonly maxTotalDenials?: number | null
}

type AutoClassifierCircuitBreakerSnapshot = {
  readonly tripped: boolean
  readonly tripReason: string | null
  readonly consecutiveDenials: number
  readonly windowDenials: number
  readonly windowEntries: number
  readonly windowSize: number
  readonly totalDenials: number
  readonly maxConsecutiveDenials: number
  readonly maxWindowDenials: number
  readonly maxTotalDenials: number | null
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (value !== undefined && Number.isFinite(value) && value >= 1) {
    return Math.floor(value)
  }
  return fallback
}

function resolveOptionalPositiveInt(
  value: number | null | undefined,
  fallback: number
): number | null {
  if (value === null) return null
  if (value !== undefined && Number.isFinite(value) && value >= 1) {
    return Math.floor(value)
  }
  return fallback
}

/**
 * Sliding-window + consecutive-streak circuit breaker for auto-classifier denials.
 * Only real model `'deny'` verdicts advance denial counters; timeouts, parse errors,
 * and aborts escalate directly without polluting the denial streak.
 */
class AutoClassifierCircuitBreaker {
  readonly #maxConsecutiveDenials: number
  readonly #maxWindowDenials: number
  readonly #windowSize: number
  readonly #maxTotalDenials: number | null
  readonly #window: Array<'allow' | 'deny'> = []
  #windowDenials = 0
  #consecutiveDenials = 0
  #totalDenials = 0
  #tripReason: string | null = null

  constructor(options: AutoClassifierCircuitBreakerOptions = {}) {
    this.#maxConsecutiveDenials = resolvePositiveInt(
      options.maxConsecutiveDenials,
      DEFAULT_CIRCUIT_BREAKER_LIMITS.maxConsecutiveDenials
    )
    this.#maxWindowDenials = resolvePositiveInt(
      options.maxWindowDenials,
      DEFAULT_CIRCUIT_BREAKER_LIMITS.maxWindowDenials
    )
    this.#windowSize = resolvePositiveInt(
      options.windowSize,
      DEFAULT_CIRCUIT_BREAKER_LIMITS.windowSize
    )
    this.#maxTotalDenials = resolveOptionalPositiveInt(
      options.maxTotalDenials,
      DEFAULT_CIRCUIT_BREAKER_LIMITS.maxTotalDenials
    )
  }

  recordAllow(): void {
    this.#consecutiveDenials = 0
    this.#pushWindow('allow')
  }

  recordDeny(): void {
    this.#consecutiveDenials += 1
    this.#totalDenials += 1
    this.#pushWindow('deny')

    if (this.#tripReason === null) {
      if (this.#consecutiveDenials >= this.#maxConsecutiveDenials) {
        this.#tripReason = `consecutive denials reached ${this.#consecutiveDenials}/${this.#maxConsecutiveDenials}`
      } else if (this.#windowDenials >= this.#maxWindowDenials) {
        this.#tripReason = `sliding-window denials reached ${this.#windowDenials}/${this.#maxWindowDenials} in last ${this.#windowSize} decisions`
      } else if (this.#maxTotalDenials !== null && this.#totalDenials >= this.#maxTotalDenials) {
        this.#tripReason = `total denials reached cap ${this.#totalDenials}/${this.#maxTotalDenials}`
      }
    }
  }

  isTripped(): boolean {
    return this.#tripReason !== null
  }

  getSnapshot(): AutoClassifierCircuitBreakerSnapshot {
    return {
      tripped: this.#tripReason !== null,
      tripReason: this.#tripReason,
      consecutiveDenials: this.#consecutiveDenials,
      windowDenials: this.#windowDenials,
      windowEntries: this.#window.length,
      windowSize: this.#windowSize,
      totalDenials: this.#totalDenials,
      maxConsecutiveDenials: this.#maxConsecutiveDenials,
      maxWindowDenials: this.#maxWindowDenials,
      maxTotalDenials: this.#maxTotalDenials
    }
  }

  reset(): void {
    this.#window.length = 0
    this.#windowDenials = 0
    this.#consecutiveDenials = 0
    this.#totalDenials = 0
    this.#tripReason = null
  }

  #pushWindow(outcome: 'allow' | 'deny'): void {
    this.#window.push(outcome)
    if (outcome === 'deny') {
      this.#windowDenials += 1
    }
    if (this.#window.length > this.#windowSize) {
      const evicted = this.#window.shift()
      if (evicted === 'deny') {
        this.#windowDenials = Math.max(0, this.#windowDenials - 1)
      }
    }
  }
}

export {
  AutoClassifierCircuitBreaker,
  type AutoClassifierCircuitBreakerOptions,
  type AutoClassifierCircuitBreakerSnapshot,
  DEFAULT_CIRCUIT_BREAKER_LIMITS
}
