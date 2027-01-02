export type ProviderErrorKind =
  | 'http'
  | 'rate_limit'
  | 'quota'
  | 'context_overflow'
  | 'transport'
  | 'incomplete_stream'
  | 'provider'

export interface ProviderErrorOptions {
  status?: number
  /** Minimum retry delay in milliseconds, measured when the response is received. */
  retryAfterMs?: number
  /** Absolute retry deadline as Unix milliseconds. */
  retryAt?: number
  /** Self-authored, payload-free diagnostic message (never raw upstream text). */
  detail?: string
  cause?: unknown
}

const messages = {
  http: 'The provider rejected the request. Check the provider settings and try again.',
  rate_limit: 'The provider rate limit was reached. Wait before trying again.',
  quota:
    'The provider quota is exhausted. Check your account billing or limits before trying again.',
  context_overflow:
    'The request exceeds the provider context limit. Shorten the conversation and try again.',
  transport: 'The connection to the provider failed. Check your connection and try again.',
  incomplete_stream: 'The provider stream ended before completion. Try the request again.',
  provider: 'The provider could not complete the request. Try again or check the provider settings.'
} satisfies Record<ProviderErrorKind, string>

/** Safe failure metadata; raw server bodies, transport messages and causes are never retained. */
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind
  readonly status?: number
  readonly retryAfterMs?: number
  readonly retryAt?: number

  constructor(kind: ProviderErrorKind, options: ProviderErrorOptions = {}) {
    // Preserve only the failure category (or a self-authored payload-free diagnostic), never upstream payloads.
    super(
      options.detail ?? messages[kind],
      options.cause === undefined
        ? undefined
        : {
            cause: new Error('An upstream provider operation failed.')
          }
    )
    this.name = 'ProviderError'
    this.kind = kind
    this.status = options.status
    this.retryAfterMs = options.retryAfterMs
    this.retryAt = options.retryAt
  }
}
