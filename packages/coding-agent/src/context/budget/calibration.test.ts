import { describe, expect, it } from 'vitest'
import { scaleCalibratedTokenCount, updateTokenCalibration } from './calibration'

describe('provider usage calibration', () => {
  it('user estimates a request when usage samples arrive, then the moving average stays within bounds', () => {
    const first = updateTokenCalibration(undefined, 1_000, 1_500)
    expect(first.factor).toBeCloseTo(1.5, 5)
    expect(first.samples).toBe(1)

    const smoothed = updateTokenCalibration(first, 1_000, 1_000, 0.3)
    expect(smoothed.factor).toBeCloseTo(1.5 * 0.7 + 1.0 * 0.3, 5)
    expect(smoothed.samples).toBe(2)

    const clampedHigh = updateTokenCalibration(undefined, 1_000, 5_000)
    expect(clampedHigh.factor).toBe(1.8)

    const clampedLow = updateTokenCalibration(undefined, 1_000, 100)
    expect(clampedLow.factor).toBe(0.6)

    // Non-positive or non-finite samples leave calibration unchanged.
    expect(updateTokenCalibration(smoothed, 0, 500)).toEqual(smoothed)
  })

  it('user scales a token count when the calibration factor changes, then positive costs stay positive', () => {
    expect(scaleCalibratedTokenCount(0, 1.8)).toBe(0)
    expect(scaleCalibratedTokenCount(-5, 1.8)).toBe(0)
    expect(scaleCalibratedTokenCount(100, 1)).toBe(100)
    expect(scaleCalibratedTokenCount(100, 1.8)).toBe(180)
    expect(scaleCalibratedTokenCount(100, 0.6)).toBe(60)
    expect(scaleCalibratedTokenCount(1, 0.6)).toBe(1)
  })
})
