const BUILTIN_PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g

const BUILTIN_SECRET_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g

function redactPlainText(text: string, redactSecrets?: readonly string[]): string {
  let output = text
    .replace(BUILTIN_PEM_PRIVATE_KEY_RE, '[REDACTED]')
    .replace(BUILTIN_SECRET_TOKEN_RE, '[REDACTED]')
  if (redactSecrets && redactSecrets.length > 0) {
    const ordered = [...redactSecrets]
      .filter((secret) => secret.length > 0)
      .sort((left, right) => right.length - left.length)
    for (const secret of ordered) {
      output = output.replaceAll(secret, '[REDACTED]')
    }
  }
  return output
}

function redactJsonStringValues(serializedJson: string, redactSecrets?: readonly string[]): string {
  return serializedJson.replace(
    /"(?:[^"\\]|\\.)*"(\s*:)?/g,
    (match: string, colon: string | undefined) => {
      if (colon !== undefined) return match
      const decoded = String(JSON.parse(match))
      const redacted = redactPlainText(decoded, redactSecrets)
      return redacted === decoded ? match : JSON.stringify(redacted)
    }
  )
}

export {
  BUILTIN_PEM_PRIVATE_KEY_RE,
  BUILTIN_SECRET_TOKEN_RE,
  redactJsonStringValues,
  redactPlainText
}
