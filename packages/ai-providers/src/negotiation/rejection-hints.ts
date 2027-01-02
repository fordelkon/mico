import {
  getFailureIdentifiers,
  isContextOverflow,
  type ProviderFailureDetails,
  readErrorBody
} from '../transport/http-errors'

type OptionalRequestFeature =
  | 'cacheControl'
  | 'cacheControlTtl'
  | 'promptCacheKey'
  | 'promptCacheRetention'
  | 'reasoningEncryptedContent'
  | 'streamOptions'
  | 'toolChoiceNone'

type ParameterRejectionHint =
  | { kind: 'context_overflow' }
  | { kind: 'thinking_disabled_unsupported' }
  | { kind: 'thinking_unsupported' }
  | { kind: 'feature'; feature: OptionalRequestFeature }
  | { kind: 'unknown' }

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

async function inspectParameterRejection(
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

export type { OptionalRequestFeature, ParameterRejectionHint }
export { inspectParameterRejection }
