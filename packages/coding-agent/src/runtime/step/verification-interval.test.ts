import { describe, expect, it } from 'vitest'
import { computeYoungDalyOptimalInterval } from './verification-interval'

describe('computeYoungDalyOptimalInterval', () => {
  it('user computes Young-Daly intervals when verification cost and failure rate are valid, then interval scales monotonically', () => {
    const lowCost = computeYoungDalyOptimalInterval(1, 0.1)
    const highCost = computeYoungDalyOptimalInterval(4, 0.1)
    const highFailure = computeYoungDalyOptimalInterval(1, 0.5)

    expect(lowCost).toBeGreaterThan(2)
    expect(lowCost).toBeLessThan(4)
    expect(highCost).not.toBeNull()
    expect(highFailure).not.toBeNull()
    expect(highCost ?? 0).toBeGreaterThan(lowCost ?? 0)
    expect(highFailure ?? 0).toBeLessThan(lowCost ?? 0)
  })

  it('user passes invalid non-finite or out-of-range parameters when computing interval, then null is returned', () => {
    expect(computeYoungDalyOptimalInterval(0, 0.1)).toBeNull()
    expect(computeYoungDalyOptimalInterval(-1, 0.1)).toBeNull()
    expect(computeYoungDalyOptimalInterval(Number.NaN, 0.1)).toBeNull()
    expect(computeYoungDalyOptimalInterval(1, 0)).toBeNull()
    expect(computeYoungDalyOptimalInterval(1, 1)).toBeNull()
    expect(computeYoungDalyOptimalInterval(1, -0.2)).toBeNull()
    expect(computeYoungDalyOptimalInterval(1, Number.POSITIVE_INFINITY)).toBeNull()
  })
})
