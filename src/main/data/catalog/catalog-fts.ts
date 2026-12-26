import type * as z from 'zod'

const NEGATIVE_SPLIT_MARKER =
  /(?:\b(?:do\s+not\s+use|don't\s+use|never\s+use|not\s+(?:meant\s+|intended\s+|suitable\s+)?for|excludes?\s*:|avoid\s+(?:using\s+)?(?:this\s+)?(?:\w+\s+){0,3}?for|avoid\s+using)\b|不适用于|不要用于|请勿用于|切勿用于|避免用于|排除\s*[:：]?)/i

type DescriptionColumns = {
  readonly positiveText: string
  readonly negativeText: string
}

function splitDescriptionColumns(
  description: string,
  whenToUse?: string,
  whenNotToUse?: string,
  excludes?: readonly string[]
): DescriptionColumns {
  const sentences = description
    .normalize('NFKC')
    .split(/(?<=[.!?;。！？\n])\s+|[\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)

  const positiveParts: string[] = []
  const negativeParts: string[] = []
  for (const sentence of sentences) {
    const match = NEGATIVE_SPLIT_MARKER.exec(sentence)
    if (!match) {
      positiveParts.push(sentence)
      continue
    }
    if (match.index > 0) {
      const before = sentence
        .slice(0, match.index)
        .replace(/[,;，；—–\s(-]+$/, '')
        .trim()
      if (before) positiveParts.push(before)
    }
    negativeParts.push(sentence.slice(match.index).trim())
  }
  if (whenToUse?.trim()) positiveParts.push(whenToUse.trim())
  if (whenNotToUse?.trim()) negativeParts.push(whenNotToUse.trim())
  if (excludes?.length) negativeParts.push(excludes.join(' '))

  return {
    positiveText: positiveParts.join(' ').trim(),
    negativeText: negativeParts.join(' ').trim()
  }
}

/** Splits camelCase/snake_case tokens into space-separated FTS5-friendly text. */
function expandIdentifiersForFts(text: string): string {
  const normalized = text.normalize('NFKC')
  const expanded = normalized
    .replace(/[._/-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  return `${normalized} ${expanded}`.trim()
}

/** Converts arbitrary user search text into a safe FTS5 MATCH expression over positive columns. */
function buildFtsMatchQuery(
  query: string,
  columns: readonly string[],
  combinator: 'AND' | 'OR' = 'AND'
): string | null {
  const tokens = query
    .normalize('NFKC')
    .replace(/[._/-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
  if (!tokens || tokens.length === 0) return null
  const unique = [
    ...new Set(tokens.filter((token) => token.length >= 2 || /\p{Script=Han}/u.test(token)))
  ]
  if (unique.length === 0) return null
  const columnPrefix = `{${columns.join(' ')}} : `
  return unique
    .map((token) => `${columnPrefix}"${token.replaceAll('"', '""')}"*`)
    .join(` ${combinator} `)
}

function parseJsonOrUndefined<T>(raw: string | null, schema: z.ZodType<T>): T | undefined {
  if (!raw) return undefined
  try {
    const parsed = schema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export {
  buildFtsMatchQuery,
  expandIdentifiersForFts,
  parseJsonOrUndefined,
  splitDescriptionColumns
}
export type { DescriptionColumns }
