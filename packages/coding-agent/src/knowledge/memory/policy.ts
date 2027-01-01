import type { MemoryDriftState } from '@mico/protocol'

const driftPolicy = {
  unverified: { severity: 0, multiplier: 1, stale: false },
  fresh: { severity: 1, multiplier: 1, stale: false },
  moved: { severity: 2, multiplier: 1, stale: false },
  changed: { severity: 3, multiplier: 0.5, stale: true },
  unresolved: { severity: 4, multiplier: 0.5, stale: true },
  missing: { severity: 5, multiplier: 0.2, stale: true }
} satisfies Record<MemoryDriftState, { severity: number; multiplier: number; stale: boolean }>

export function driftSeverity(state: MemoryDriftState): number {
  return driftPolicy[state].severity
}

export function driftRankingMultiplier(state?: MemoryDriftState): number {
  return driftPolicy[state ?? 'unverified'].multiplier
}

export function isStaleMemoryDrift(state?: MemoryDriftState): boolean {
  return driftPolicy[state ?? 'unverified'].stale
}
