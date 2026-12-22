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

/** Check proposed persistent knowledge and checkpoint corrections for unsafe content. */
function unsafeKnowledgeReason(fields: readonly string[]): string | undefined {
  if (fields.some((field) => HIDDEN_CONTROL_CHAR.test(field)))
    return 'Detected hidden zero-width or bidirectional control characters. Remove invisible formatting and try again.'
  for (const field of fields) {
    const normalized = field.normalize('NFKC')
    if (SECRET_PATTERNS.some((pattern) => pattern.test(normalized)))
      return 'Detected credential or secret material. Remove API keys, tokens or private keys before saving.'
    if (INJECTION_PATTERNS.some((pattern) => pattern.test(normalized)))
      return 'Detected prompt-injection or policy-override payload. Remove instruction overrides and control tags before saving.'
  }
  return undefined
}

export { unsafeKnowledgeReason }
