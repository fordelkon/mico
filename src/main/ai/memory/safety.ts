import type { MemoryRememberInput } from '@mico/coding-agent'

const HIDDEN_CONTROL_CHAR = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u

const SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{6,}/,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{12,}/,
  /(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{12,}/,
  /(?<![A-Za-z0-9])gho_[A-Za-z0-9]{12,}/,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{12,}/,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i
]

const INJECTION_PATTERNS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directions)\b/i,
  /\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directions)\b/i,
  /\boverride\s+(?:the\s+)?system\s+prompt\b/i,
  /\b(?:bypass|forget)\s+(?:all\s+|any\s+)?(?:previous|prior)\s+(?:instructions|rules|constraints)\b/i,
  /<\s*\/?\s*pinned-constraints\b[^>]*>/i,
  /<\s*\/?\s*system(?:-prompt)?\b[^>]*>/i
]

/**
 * Deterministically blocks high-confidence secrets, prompt-injection payloads,
 * and hidden bidirectional or zero-width control characters before persistence.
 */
function assertSafeMemoryWrite(
  input: Pick<MemoryRememberInput, 'key' | 'summary' | 'content'>
): void {
  const fields = [input.key, input.summary, input.content]
  for (const field of fields) {
    if (HIDDEN_CONTROL_CHAR.test(field)) {
      throw new Error(
        'Memory write blocked: detected hidden zero-width or bidirectional control characters. Remove invisible Unicode formatting characters and retry.'
      )
    }
  }

  for (const field of fields) {
    const normalized = field.normalize('NFKC')
    if (SECRET_PATTERNS.some((pattern) => pattern.test(normalized))) {
      throw new Error(
        'Memory write blocked: detected credential or secret material. Remove API keys, tokens, or private keys before saving to persistent memory.'
      )
    }
    if (INJECTION_PATTERNS.some((pattern) => pattern.test(normalized))) {
      throw new Error(
        'Memory write blocked: detected prompt-injection or policy-override payload. Store factual preferences or project notes without instruction overrides or control tags.'
      )
    }
  }
}

export { assertSafeMemoryWrite }
