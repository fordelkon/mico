import * as z from 'zod'
import type { JsonValue } from '../provider/contracts'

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

export type OptionalRequestFeature =
  | 'cacheControl'
  | 'cacheControlTtl'
  | 'promptCacheKey'
  | 'promptCacheRetention'
  | 'reasoningEncryptedContent'
  | 'streamOptions'
  | 'thinkingDisabled'
  | 'toolChoiceNone'

export type ParameterRejectionHint =
  | { kind: 'context_overflow' }
  | { kind: 'thinking_disabled_unsupported' }
  | { kind: 'thinking_unsupported' }
  | { kind: 'feature'; feature: OptionalRequestFeature }
  | { kind: 'unknown' }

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
const THINKING_DISABLED_UNSUPPORTED_PATTERNS: readonly RegExp[] = [
  /\bthinking\.type\b.{0,80}\bdisabled\b/i,
  /\bdisabled\b.{0,40}\bthinking\.type\b/i,
  /\bunsupported\s+thinking\.type\b(?!.{0,30}\b(?:adaptive|enabled)\b)/i,
  /\b(?:reasoning_effort|reasoning\.effort)\b.{0,80}\bnone\b.{0,80}\b(?:unsupported|invalid|not supported|must be|only supports?|supported values)\b/i,
  /\b(?:reasoning_effort|reasoning\.effort)\b.{0,80}\b(?:unsupported|invalid|not supported|must be)\b.{0,80}\bnone\b/i
]
const THINKING_PARAM_RE =
  /^(?:thinking|reasoning_effort|reasoning|budget_tokens|output_config)(?:\.|$)/i
const THINKING_UNSUPPORTED_PATTERNS: readonly RegExp[] = [
  /\b(?:thinking|reasoning_effort|reasoning\.effort|budget_tokens|output_config)\b/i,
  /(?:parameter|field|property|input|key)\s*[:'"`]?\s*reasoning\b/i,
  /\breasoning\b.{0,40}\b(?:unsupported|invalid|not supported|unknown|unrecognized|not allowed|not permitted)\b/i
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

function classifyParameterRejection(
  details: ProviderFailureDetails | undefined
): ParameterRejectionHint {
  if (!details) return { kind: 'unknown' }
  if (isContextOverflow(details)) return { kind: 'context_overflow' }

  const param = details.param?.trim() ?? ''
  const identifiers = getFailureIdentifiers(details)
  const combined = [param, ...identifiers, details.message ?? ''].filter(Boolean).join(' ')
  if (!combined) return { kind: 'unknown' }

  if (THINKING_DISABLED_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(combined))) {
    return { kind: 'thinking_disabled_unsupported' }
  }
  if (/\bencrypted_content\b/i.test(combined)) {
    return { kind: 'feature', feature: 'reasoningEncryptedContent' }
  }
  if (/\b(?:stream_options|include_usage)\b/i.test(combined)) {
    return { kind: 'feature', feature: 'streamOptions' }
  }
  if (/\bprompt_cache_retention\b/i.test(combined)) {
    return { kind: 'feature', feature: 'promptCacheRetention' }
  }
  if (/\bprompt_cache_key\b/i.test(combined)) {
    return { kind: 'feature', feature: 'promptCacheKey' }
  }
  if (/\bcache_control\b/i.test(combined) && /\bttl\b/i.test(combined)) {
    return { kind: 'feature', feature: 'cacheControlTtl' }
  }
  if (/\bcache_control\b/i.test(combined)) {
    return { kind: 'feature', feature: 'cacheControl' }
  }
  if (/\btool_choice\b/i.test(combined)) {
    return { kind: 'feature', feature: 'toolChoiceNone' }
  }
  if (
    (param && THINKING_PARAM_RE.test(param)) ||
    THINKING_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(combined))
  ) {
    return { kind: 'thinking_unsupported' }
  }
  return { kind: 'unknown' }
}

export function providerApiError(value: JsonValue | undefined): ProviderError {
  const details = parseFailure(value)
  if (isContextOverflow(details)) return new ProviderError('context_overflow')
  if (isQuotaExhausted(details)) {
    return new ProviderError('quota', retryTiming(undefined, details, true))
  }
  if (isStreamRateLimit(details)) {
    return new ProviderError('rate_limit', retryTiming(undefined, details, true))
  }
  return new ProviderError('provider')
}

const EXPLICIT_TIMESTAMP_RE =
  /\b(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?\s*(?:(Z|UTC|GMT)|([+-])(\d{2}):?(\d{2})(?:\s+[A-Z]{2,5})?)\b/g
const RELATIVE_MESSAGE_TIMING_RE =
  /\b(?:try again|retry|reset(?:s|ting)?|available again|wait)\s+(?:(?:in|after)\s+)?([^.,;!\n]{1,64})/gi
const MAX_MESSAGE_RELATIVE_MS = 365 * 86_400_000
const DURATION_UNIT_MS = new Map<string, number>([
  ['ms', 1],
  ['msec', 1],
  ['msecs', 1],
  ['millisecond', 1],
  ['milliseconds', 1],
  ['s', 1_000],
  ['sec', 1_000],
  ['secs', 1_000],
  ['second', 1_000],
  ['seconds', 1_000],
  ['m', 60_000],
  ['min', 60_000],
  ['mins', 60_000],
  ['minute', 60_000],
  ['minutes', 60_000],
  ['h', 3_600_000],
  ['hr', 3_600_000],
  ['hrs', 3_600_000],
  ['hour', 3_600_000],
  ['hours', 3_600_000],
  ['d', 86_400_000],
  ['day', 86_400_000],
  ['days', 86_400_000]
])
const DURATION_TOKEN_RE =
  /^(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?=$|[\s,.;:!?)(\]]|\d)/i
const DURATION_SEP_RE = /^(?:[\s,]+(?:and\s+)?|\s*)/i

function timestampFromMatch(match: RegExpMatchArray): number | undefined {
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const millisecond = match[7] ? Number(match[7].slice(0, 3).padEnd(3, '0')) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return undefined
  }
  const baseUtc = Date.UTC(year, month - 1, day, hour, minute, second, millisecond)
  const check = new Date(baseUtc)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return undefined
  }
  let offsetMs = 0
  if (!match[8]) {
    const tzHours = Number(match[10])
    const tzMinutes = Number(match[11])
    if (tzHours > 23 || tzMinutes > 59) return undefined
    const sign = match[9] === '-' ? -1 : 1
    offsetMs = sign * (tzHours * 60 + tzMinutes) * 60_000
  }
  const utcMs = baseUtc - offsetMs
  return Number.isSafeInteger(utcMs) ? utcMs : undefined
}

function parseDurationMs(raw: string, exact: boolean): number | undefined {
  let rest = raw.trim()
  if (!rest) return undefined
  let totalMs = 0
  let count = 0
  while (rest.length > 0 && count < 6) {
    if (count > 0) {
      const sep = DURATION_SEP_RE.exec(rest)
      const nextRest = sep ? rest.slice(sep[0].length) : rest
      if (!DURATION_TOKEN_RE.test(nextRest)) break
      rest = nextRest
    }
    const token = DURATION_TOKEN_RE.exec(rest)
    if (!token) break
    const amount = Number(token[1])
    const unitKey = token[2]?.toLowerCase()
    const unitMs = unitKey ? DURATION_UNIT_MS.get(unitKey) : undefined
    if (!Number.isFinite(amount) || amount < 0 || unitMs === undefined) return undefined
    totalMs += amount * unitMs
    count += 1
    rest = rest.slice(token[0].length)
  }
  if (count === 0) return undefined
  if (exact && rest.trim().length > 0) return undefined
  const rounded = Math.ceil(totalMs)
  return Number.isSafeInteger(rounded) && rounded >= 0 ? rounded : undefined
}

function parseResetHeaderValue(raw: string, now: number): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  for (const match of trimmed.matchAll(EXPLICIT_TIMESTAMP_RE)) {
    if (match[0] === trimmed) return timestampFromMatch(match)
  }
  if (/^[A-Za-z]{3},?\s/.test(trimmed)) {
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && Number.isSafeInteger(parsed) ? parsed : undefined
  }
  const durationMs = parseDurationMs(trimmed, true)
  if (durationMs !== undefined && Number.isSafeInteger(now + durationMs)) {
    return now + durationMs
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed)
    if (!Number.isFinite(numeric) || numeric < 0) return undefined
    if (numeric >= 1_000_000_000_000) {
      const ms = Math.round(numeric)
      return Number.isSafeInteger(ms) ? ms : undefined
    }
    if (numeric >= 1_000_000_000) {
      const ms = Math.round(numeric * 1000)
      return Number.isSafeInteger(ms) ? ms : undefined
    }
    const delayMs = Math.ceil(numeric * 1000)
    return Number.isSafeInteger(delayMs) && Number.isSafeInteger(now + delayMs)
      ? now + delayMs
      : undefined
  }
  return undefined
}

function parseMessageDeadlines(message: string, now: number): number[] {
  const deadlines: number[] = []
  for (const match of message.matchAll(EXPLICIT_TIMESTAMP_RE)) {
    const parsed = timestampFromMatch(match)
    if (parsed !== undefined && parsed > now && Number.isSafeInteger(parsed - now)) {
      deadlines.push(parsed)
    }
  }
  for (const match of message.matchAll(RELATIVE_MESSAGE_TIMING_RE)) {
    const fragment = match[1]
    if (!fragment) continue
    const durationMs = parseDurationMs(fragment, false)
    if (
      durationMs !== undefined &&
      durationMs > 0 &&
      durationMs <= MAX_MESSAGE_RELATIVE_MS &&
      Number.isSafeInteger(now + durationMs)
    ) {
      deadlines.push(now + durationMs)
    }
  }
  return deadlines
}

function retryTiming(
  headers: Headers | undefined,
  details: ProviderFailureDetails | undefined,
  parseMessage: boolean
): Pick<ProviderErrorOptions, 'retryAfterMs' | 'retryAt'> {
  const now = Date.now()
  let maxDeadline: number | undefined
  let hasImmediateZero = false

  const recordDeadline = (candidate: number | undefined, allowZero = false): void => {
    if (candidate === undefined || !Number.isSafeInteger(candidate)) return
    if (candidate === now && allowZero) {
      hasImmediateZero = true
      return
    }
    if (candidate <= now || !Number.isSafeInteger(candidate - now)) return
    if (maxDeadline === undefined || candidate > maxDeadline) maxDeadline = candidate
  }

  if (headers) {
    const retryAfterMsHeader = headers.get('retry-after-ms')?.trim()
    if (retryAfterMsHeader && /^\d+(?:\.\d+)?$/.test(retryAfterMsHeader)) {
      const delayMs = Math.ceil(Number(retryAfterMsHeader))
      if (Number.isSafeInteger(delayMs) && delayMs >= 0 && Number.isSafeInteger(now + delayMs)) {
        recordDeadline(now + delayMs, true)
      }
    }

    const retryAfterHeader = headers.get('retry-after')?.trim()
    if (retryAfterHeader) {
      if (/^\d+(?:\.\d+)?$/.test(retryAfterHeader)) {
        const delayMs = Math.ceil(Number(retryAfterHeader) * 1000)
        if (Number.isSafeInteger(delayMs) && delayMs >= 0 && Number.isSafeInteger(now + delayMs)) {
          recordDeadline(now + delayMs, true)
        }
      } else if (/^[A-Za-z]{3},?\s/.test(retryAfterHeader)) {
        // A Retry-After date must be an HTTP date, not a number Date.parse happens to accept.
        const retryAt = Date.parse(retryAfterHeader)
        if (Number.isFinite(retryAt) && Number.isSafeInteger(retryAt)) {
          recordDeadline(retryAt)
        }
      }
    }

    for (const [name, value] of headers.entries()) {
      const anthropicMatch = /^anthropic-ratelimit-(.+)-reset$/.exec(name)
      if (anthropicMatch?.[1]) {
        const remaining = headers.get(`anthropic-ratelimit-${anthropicMatch[1]}-remaining`)?.trim()
        if (remaining === '0') {
          recordDeadline(parseResetHeaderValue(value, now))
        }
        continue
      }
      if (name === 'x-ratelimit-reset') {
        const remaining = headers.get('x-ratelimit-remaining')?.trim()
        if (remaining === undefined || remaining === '' || remaining === '0') {
          recordDeadline(parseResetHeaderValue(value, now))
        }
        continue
      }
      const xRateLimitMatch = /^x-ratelimit-reset-(.+)$/.exec(name)
      if (xRateLimitMatch?.[1]) {
        const remaining = headers.get(`x-ratelimit-remaining-${xRateLimitMatch[1]}`)?.trim()
        if (remaining === undefined || remaining === '' || remaining === '0') {
          recordDeadline(parseResetHeaderValue(value, now))
        }
      }
    }
  }

  if (parseMessage && details?.message) {
    for (const deadline of parseMessageDeadlines(details.message, now)) {
      recordDeadline(deadline)
    }
  }

  if (maxDeadline !== undefined) {
    return { retryAfterMs: maxDeadline - now, retryAt: maxDeadline }
  }
  if (hasImmediateZero) {
    return { retryAfterMs: 0, retryAt: now }
  }
  return {}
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

export async function inspectParameterRejection(
  response: Response,
  signal?: AbortSignal
): Promise<ParameterRejectionHint> {
  if (![400, 413, 422].includes(response.status)) return { kind: 'unknown' }
  const details = await readErrorBody(response.clone(), signal)
  if (response.status === 413) {
    return isContextOverflow(details) ? { kind: 'context_overflow' } : { kind: 'unknown' }
  }
  return classifyParameterRejection(details)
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
    const timing = retryTiming(response.headers, body, allowMessageTiming)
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
