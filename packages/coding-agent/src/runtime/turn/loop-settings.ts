interface TurnLoopPolicy {
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  stepStallTimeoutMs?: number
  validateResponse?: (text: string) => string | null
  disableMidTurnCompaction?: boolean
  maxDurationMs?: number
  disableCompaction?: boolean
}

type TurnLoopDefaults = Readonly<Omit<TurnLoopPolicy, 'maxDurationMs' | 'disableCompaction'>>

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
  policy: TurnLoopPolicy | undefined,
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
export type { ResolvedTurnLoopSettings, TurnLoopDefaults, TurnLoopPolicy }
