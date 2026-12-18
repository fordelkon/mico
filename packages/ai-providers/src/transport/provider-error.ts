import * as z from 'zod'
import type { JsonValue } from '../contracts'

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
    // Preserve only the failure category, never an upstream message/stack/body.
    super(
      messages[kind],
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

const OptionalErrorFieldSchema = z.string().nullable().optional().catch(undefined)
const OptionalErrorCodeSchema = z
  .union([z.string(), z.number().transform((value) => String(value))])
  .nullable()
  .optional()
  .catch(undefined)
const ErrorDetailsSchema = z.object({
  code: OptionalErrorCodeSchema,
  type: OptionalErrorFieldSchema,
  message: OptionalErrorFieldSchema
})
const ErrorEnvelopeSchema = z.object({
  error: z.union([z.string(), ErrorDetailsSchema]).optional()
})
const contextCodes = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'context_overflow',
  'model_context_window_exceeded',
  'prompt_too_long',
  'input_too_long',
  'too_many_tokens',
  'request_too_large'
])
const quotaCodes = new Set([
  'insufficient_quota',
  'quota_exceeded',
  'billing_hard_limit_reached',
  'billing_not_active',
  'insufficient_balance',
  'gousagelimiterror',
  '1308'
])
const streamRateLimitCodes = new Set([
  'overloaded_error',
  'rate_limit_error',
  'rate_limit_exceeded'
])
const QUOTA_PATTERNS: readonly RegExp[] = [
  /\binsufficient[\s_-]?quota\b/i,
  /\bquota[\s_-]?(?:exceeded|exhausted|depleted|reached|limit)\b/i,
  /\bexceeded\b.{0,40}\bquota\b/i,
  /(?:^|[^a-z0-9])billing(?:$|[^a-z0-9])/i,
  /\bgousagelimiterror\b/i,
  /\b(?:monthly|daily|weekly)\b.{0,30}\b(?:usage|token|request|spend\w*|credit)?\s*limit\b/i,
  /\busage[\s_-]?limit\b.{0,40}\b(?:exhausted|exceeded|reached|depleted)\b/i,
  /\b(?:exhausted|exceeded|reached|depleted)\b.{0,40}\busage[\s_-]?limit\b/i,
  /\b(?:insufficient|depleted|zero|no)\b.{0,30}\b(?:credits?|balance|funds)\b/i,
  /\bcredit\s+balance\b.{0,30}\b(?:too low|insufficient|exhausted|depleted|zero)\b/i
]
const NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /\bthrottl\w*/i,
  /\brate[\s_-]?limit/i,
  /\btoo many requests\b/i,
  /\btokens?\s+per\s+min(?:ute)?\b/i,
  /\btokens?\s+per\s+sec(?:ond)?\b/i,
  /\brequests?\s+per\s+min(?:ute)?\b/i,
  /\b(?:tpm|rpm)\b/i,
  /\b(?:insufficient|exceeded)[\s_-]?quota\b/i,
  /\bquota[\s_-]?exceeded\b/i,
  /\bbilling[\s_-]?hard[\s_-]?limit/i,
  /\bplease wait\b.{0,40}\b(?:try|trying) again\b/i
]
const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /\bprompt is too long\b/i,
  /\binput length and max_tokens exceed context limit\b/i,
  /\bmaximum context length\b/i,
  /\binput exceeds the context window\b/i,
  /\bcontext (?:window|length|limit)\b.{0,80}\b(?:exceed\w*|too long|maximum|limit)/i,
  /\b(?:exceed\w*|too long)\b.{0,80}\bcontext (?:window|length|limit)\b/i,
  /\bexceeds? the maximum number of tokens\b/i,
  /\binput token count\b.{0,80}\bexceeds?\b/i,
  /\binput is too long\b/i,
  /\breduce the length of the messages\b/i,
  /\brequest too large\b/i,
  /\btoo many tokens\b/i,
  /\bexceeds? the available context size\b/i,
  /\bcontext size has been exceeded\b/i,
  /\bcontext length exceeded\b/i,
  /\bn_ctx\b/i,
  /\bprompt token count\b.{0,80}\bexceeds?\b/i,
  /\binput (?:tokens?|length)\b.{0,60}\bexceeds?\b.{0,40}\b(?:maximum|limit|context)/i
]

type ProviderFailureDetails = z.infer<typeof ErrorDetailsSchema>

// Parse the untrusted error envelope at the boundary; only classification fields survive.
function parseFailure(value: JsonValue | undefined): ProviderFailureDetails | undefined {
  const envelope = ErrorEnvelopeSchema.safeParse(value)
  const error = envelope.success && envelope.data.error !== undefined ? envelope.data.error : value
  const details = ErrorDetailsSchema.safeParse(error)
  if (details.success) return details.data
  const message = z.string().safeParse(error)
  return message.success ? { message: message.data } : undefined
}

function getFailureIdentifiers(details: ProviderFailureDetails | undefined): string[] {
  const identifiers: string[] = []
  if (details?.code) identifiers.push(details.code)
  if (details?.type) identifiers.push(details.type)
  return identifiers
}

function isContextOverflow(details: ProviderFailureDetails | undefined): boolean {
  if (!details) return false
  const identifiers = getFailureIdentifiers(details)
  const message = details.message
  const inspected = message ? [...identifiers, message] : identifiers
  if (inspected.some((text) => NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text))))
    return false
  if (identifiers.some((identifier) => contextCodes.has(identifier.toLowerCase()))) return true
  return Boolean(message && OVERFLOW_PATTERNS.some((pattern) => pattern.test(message)))
}

function isStreamRateLimit(details: ProviderFailureDetails | undefined): boolean {
  if (!details) return false
  return getFailureIdentifiers(details).some((identifier) =>
    streamRateLimitCodes.has(identifier.toLowerCase())
  )
}

function isQuotaExhausted(details: ProviderFailureDetails | undefined): boolean {
  if (!details) return false
  const identifiers = getFailureIdentifiers(details)
  if (identifiers.some((identifier) => quotaCodes.has(identifier.toLowerCase()))) return true
  const inspected = details.message ? [...identifiers, details.message] : identifiers
  return inspected.some((text) => QUOTA_PATTERNS.some((pattern) => pattern.test(text)))
}

export function providerApiError(value: JsonValue | undefined): ProviderError {
  const details = parseFailure(value)
  if (isContextOverflow(details)) return new ProviderError('context_overflow')
  if (isStreamRateLimit(details)) return new ProviderError('rate_limit')
  return new ProviderError('provider')
}

function retryTiming(
  header: string | null
): Pick<ProviderErrorOptions, 'retryAfterMs' | 'retryAt'> {
  if (!header) return {}
  const now = Date.now()
  if (/^\d+$/.test(header.trim())) {
    const retryAfterMs = Number(header) * 1000
    return Number.isSafeInteger(retryAfterMs) && Number.isSafeInteger(now + retryAfterMs)
      ? { retryAfterMs, retryAt: now + retryAfterMs }
      : {}
  }
  // A Retry-After date must be an HTTP date, not a number Date.parse happens to accept.
  if (!/^[A-Za-z]{3},?\s/.test(header)) return {}
  const retryAt = Date.parse(header)
  return Number.isFinite(retryAt) ? { retryAfterMs: Math.max(0, retryAt - now), retryAt } : {}
}

const MAX_ERROR_BYTES = 16_384

const ERROR_BODY_TIMEOUT_MS = 1000

async function readErrorBody(
  response: Response,
  signal?: AbortSignal
): Promise<ProviderFailureDetails | undefined> {
  signal?.throwIfAborted()
  const reader = response.body?.getReader()
  if (!reader) return undefined
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  let timeout: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const interrupted = new Promise<undefined>((resolve, reject) => {
    timeout = setTimeout(() => resolve(undefined), ERROR_BODY_TIMEOUT_MS)
    onAbort = () => reject(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  const read = async (): Promise<ProviderFailureDetails | undefined> => {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_ERROR_BYTES) return undefined
      text += decoder.decode(value, { stream: true })
    }
    const rawBody = text + decoder.decode()
    try {
      return parseFailure(JSON.parse(rawBody))
    } catch {
      const trimmed = rawBody.trim()
      return trimmed ? { message: trimmed } : undefined
    }
  }
  try {
    return await Promise.race([read(), interrupted])
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof Error && cause.name === 'AbortError') throw cause
    return undefined
  } finally {
    clearTimeout(timeout)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    // A cloned response is a tee; awaiting cancellation may wait for its sibling.
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function responseHasContextOverflow(
  response: Response,
  signal?: AbortSignal
): Promise<boolean> {
  return (
    [400, 413, 422].includes(response.status) &&
    isContextOverflow(await readErrorBody(response.clone(), signal))
  )
}

export async function assertProviderResponse(
  response: Response,
  signal?: AbortSignal
): Promise<void> {
  if (!response.ok) {
    const timing = retryTiming(response.headers.get('retry-after'))
    const body = await readErrorBody(response, signal)
    const kind =
      response.status === 429
        ? isQuotaExhausted(body)
          ? 'quota'
          : 'rate_limit'
        : [400, 413, 422].includes(response.status) && isContextOverflow(body)
          ? 'context_overflow'
          : 'http'
    throw new ProviderError(kind, { status: response.status, ...timing })
  }
  if (!response.body) throw new ProviderError('incomplete_stream')
}

export function throwNormalizedTransportError(cause: unknown): never {
  if (cause instanceof ProviderError) throw cause
  if (cause instanceof SyntaxError) throw new ProviderError('provider', { cause })
  if (cause instanceof TypeError || (cause instanceof Error && cause.name === 'TimeoutError'))
    throw new ProviderError('transport', { cause })
  throw cause
}

export function safeProviderFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    try {
      return await fetch(input, init)
    } catch (error) {
      throwNormalizedTransportError(error)
    }
  }
}
