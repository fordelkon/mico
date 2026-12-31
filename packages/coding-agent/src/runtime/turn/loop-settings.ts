import type { TurnPolicy } from './policy'

interface TurnLoopDefaults {
  readonly maxSteps?: number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly stepStallTimeoutMs?: number
  readonly validateResponse?: (text: string) => string | null
  readonly disableMidTurnCompaction?: boolean
}

interface ResolvedTurnLoopSettings {
  readonly maxSteps: number | undefined
  readonly maxDurationMs: number | undefined
  readonly maxAttempts: number | undefined
  readonly retryDelayMs: number | undefined
  readonly stepStallTimeoutMs: number | undefined
  readonly validateResponse: ((text: string) => string | null) | undefined
  readonly disableMidTurnCompaction: boolean
}

function resolveTurnLoopSettings(
  defaults: TurnLoopDefaults,
  policy: TurnPolicy | undefined,
  overrides: Pick<TurnLoopDefaults, 'validateResponse'> | undefined
): ResolvedTurnLoopSettings {
  const maxSteps =
    policy?.maxSteps !== undefined
      ? Math.min(defaults.maxSteps ?? policy.maxSteps, policy.maxSteps)
      : defaults.maxSteps
  const maxDurationMs =
    policy?.maxDurationMs && policy.maxDurationMs > 0 ? policy.maxDurationMs : undefined
  return {
    maxSteps,
    maxDurationMs,
    maxAttempts: policy?.maxAttempts ?? defaults.maxAttempts,
    retryDelayMs: policy?.retryDelayMs ?? defaults.retryDelayMs,
    stepStallTimeoutMs: policy?.stepStallTimeoutMs ?? defaults.stepStallTimeoutMs,
    validateResponse:
      overrides?.validateResponse ?? policy?.validateResponse ?? defaults.validateResponse,
    disableMidTurnCompaction: Boolean(
      defaults.disableMidTurnCompaction ||
        policy?.disableMidTurnCompaction ||
        policy?.disableCompaction
    )
  }
}

export { resolveTurnLoopSettings }
export type { ResolvedTurnLoopSettings, TurnLoopDefaults }
