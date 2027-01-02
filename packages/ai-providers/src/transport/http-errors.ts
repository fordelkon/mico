import type { JsonValue } from '@mico/protocol'
import * as z from 'zod'
import { ProviderError } from '../contracts/errors'
import { parseRetryTiming } from './retry-timing'

const OptionalErrorFieldSchema = z.string().nullable().optional().catch(undefined)
const OptionalErrorCodeSchema = z
  .union([z.string(), z.number().transform((value) => String(value))])
  .nullable()
  .optional()
  .catch(undefined)
const ErrorDetailsSchema = z.object({
  code: OptionalErrorCodeSchema,
  type: OptionalErrorFieldSchema,
  param: OptionalErrorFieldSchema,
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
  '1308',
  'accountquotaexceeded',
  'freeusagelimiterror',
  'credit_balance_exhausted',
  'organization_usage_limit_exceeded',
  'api_key_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_spend_limit_exceeded',
  'spend_limit_reached',
  'usage_limit_reached',
  'usage_not_included',
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_workplace_individual_usage_limit_exceeded'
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
  /\b(?:monthly|daily|weekly|hourly|\d+-hour|rolling)\b.{0,30}\b(?:usage|token|request|spend\w*|credit|quota)?\s*limit\b/i,
  /\b(?:hourly|\d+-hour|rolling)\b.{0,30}\bquota\b/i,
  /\busage[\s_-]?limit\b.{0,40}\b(?:exhausted|exceeded|reached|depleted)\b/i,
  /\b(?:exhausted|exceeded|reached|depleted)\b.{0,40}\busage[\s_-]?limit\b/i,
  /\b(?:insufficient|depleted|zero|no)\b.{0,30}\b(?:credits?|balance|funds)\b/i,
  /\bcredit\s+balance\b.{0,30}\b(?:too low|insufficient|exhausted|depleted|zero)\b/i,
  /(?:余额不足|额度已用完|用量已达上限)/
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

export type ProviderFailureDetails = z.infer<typeof ErrorDetailsSchema>

// Parse the untrusted error envelope at the boundary; only classification fields survive.
function parseFailure(value: JsonValue | undefined): ProviderFailureDetails | undefined {
  const envelope = ErrorEnvelopeSchema.safeParse(value)
  const error = envelope.success && envelope.data.error !== undefined ? envelope.data.error : value
  const details = ErrorDetailsSchema.safeParse(error)
  if (details.success) return details.data
  const message = z.string().safeParse(error)
  return message.success ? { message: message.data } : undefined
}

export function getFailureIdentifiers(details: ProviderFailureDetails | undefined): string[] {
  const identifiers: string[] = []
  if (details?.code) identifiers.push(details.code)
  if (details?.type) identifiers.push(details.type)
  return identifiers
}

export function isContextOverflow(details: ProviderFailureDetails | undefined): boolean {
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
  if (isQuotaExhausted(details)) {
    return new ProviderError('quota', parseRetryTiming(undefined, details?.message))
  }
  if (isStreamRateLimit(details)) {
    return new ProviderError('rate_limit', parseRetryTiming(undefined, details?.message))
  }
  return new ProviderError('provider')
}

const MAX_ERROR_BYTES = 16_384

const ERROR_BODY_TIMEOUT_MS = 1000

export async function readErrorBody(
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

export async function assertProviderResponse(
  response: Response,
  signal?: AbortSignal
): Promise<void> {
  if (!response.ok) {
    const body = await readErrorBody(response, signal)
    const kind =
      response.status === 429
        ? isQuotaExhausted(body)
          ? 'quota'
          : 'rate_limit'
        : [400, 413, 422].includes(response.status) && isContextOverflow(body)
          ? 'context_overflow'
          : 'http'
    const allowMessageTiming =
      response.status === 429 ||
      response.status === 503 ||
      kind === 'quota' ||
      kind === 'rate_limit'
    const timing = parseRetryTiming(
      response.headers,
      allowMessageTiming ? body?.message : undefined
    )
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
