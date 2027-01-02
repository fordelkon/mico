const RESERVED_TS_KEYWORDS = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'let',
  'static',
  'implements',
  'interface',
  'package',
  'private',
  'protected',
  'public',
  'await'
])

function sanitizeIdentifier(raw: string, fallback = 'fn'): string {
  let candidate = raw.trim().replace(/[^A-Za-z0-9_$]+/g, '_')
  candidate = candidate.replace(/^_+|_+$/g, '') || fallback
  if (/^[0-9]/.test(candidate)) {
    candidate = `_${candidate}`
  }
  if (RESERVED_TS_KEYWORDS.has(candidate)) {
    candidate = `${candidate}_`
  }
  return candidate
}

function toCamelCaseMethodName(toolName: string): string {
  const parts = toolName
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
  if (parts.length === 0) return 'tool'
  const [first, ...rest] = parts
  const combined =
    first.toLowerCase() +
    rest.map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join('')
  return sanitizeIdentifier(combined, 'tool')
}

/** Normalizes identifiers for case- and punctuation-insensitive lookup (`plan_edits` === `planEdits`). */
function normalizeLooseIdentifier(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function toServerSlug(serverName: string): string {
  const lowered = serverName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return sanitizeIdentifier(lowered || 'server', 'server')
}

function uniqueIdentifier(base: string, used: Set<string>): string {
  let name = base
  for (let suffix = 2; used.has(name); suffix += 1) name = `${base}_${suffix}`
  used.add(name)
  return name
}

export {
  normalizeLooseIdentifier,
  sanitizeIdentifier,
  toCamelCaseMethodName,
  toServerSlug,
  uniqueIdentifier
}
