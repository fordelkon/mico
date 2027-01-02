export interface RetryTiming {
  /** Minimum retry delay in milliseconds, measured when the response is received. */
  retryAfterMs?: number
  /** Absolute retry deadline as Unix milliseconds. */
  retryAt?: number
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

/**
 * Extracts the latest future retry deadline from HTTP retry/rate-limit headers
 * and an optional provider diagnostic message.
 */
export function parseRetryTiming(
  headers?: Headers,
  message?: string | null,
  now = Date.now()
): RetryTiming {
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

  if (message) {
    for (const deadline of parseMessageDeadlines(message, now)) {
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
