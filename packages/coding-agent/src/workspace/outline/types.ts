/**
 * Shared types, extension registries, and signature helpers for the zero-dependency
 * source symbol outline and source-block extractor.
 */

export const MAX_EXPORT_OUTLINE_SYMBOLS = 8
export const MAX_SIGNATURE_CHARS = 120
export const MAX_HEADER_SCAN_LINES = 6

export const OUTLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.py',
  '.go',
  '.rs'
])

export const EXTENDED_CODE_OUTLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.java',
  '.swift',
  '.sh'
])

export const DOCUMENT_OUTLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.mdx',
  '.json',
  '.yaml',
  '.yml',
  '.sql',
  '.css',
  '.scss',
  '.html',
  '.vue',
  '.svelte'
])

export const CODE_SYMBOL_EXTENSIONS: ReadonlySet<string> = new Set([
  ...OUTLINE_EXTENSIONS,
  ...EXTENDED_CODE_OUTLINE_EXTENSIONS
])

export const ALL_OUTLINE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...CODE_SYMBOL_EXTENSIONS,
  ...DOCUMENT_OUTLINE_EXTENSIONS
])

export function isOutlineSourceExtension(ext: string): boolean {
  return OUTLINE_EXTENSIONS.has(ext.toLowerCase())
}

/** Returns true for all 15 supported code, config, markup, and document outline formats. */
export function isOutlineExtension(ext: string): boolean {
  return ALL_OUTLINE_EXTENSIONS.has(ext.toLowerCase())
}

export interface SymbolOutlineEntry {
  kind: string
  name: string
  signature: string
  startLine: number
  endLine?: number
  exported: boolean
}

export interface ExtractSymbolOutlineOptions {
  maxSymbols?: number
  includeUnexported?: boolean
}

export interface SymbolSourceBlock {
  startLine: number
  endLine: number
  text: string
}

export interface MatchedDeclaration {
  kind: string
  name: string
  exported: boolean
}

export type AddExportSymbolFn = (label: string, symbolName?: string) => void

export function isIdentifierStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

export function isIdentifierPart(ch: string): boolean {
  return isIdentifierStart(ch) || (ch >= '0' && ch <= '9')
}

export function truncateSignature(raw: string): string {
  const collapsed = raw
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/,\s*\)/g, ')')
    .replace(/,\s*$/, '')
    .trim()
  if (collapsed.length <= MAX_SIGNATURE_CHARS) return collapsed
  return `${collapsed.slice(0, MAX_SIGNATURE_CHARS - 1).trimEnd()}…`
}

export function stripTrailingBlockOpen(text: string): string {
  return text
    .replace(/\s*\{\s*$/, '')
    .replace(/\s*;\s*$/, '')
    .trim()
}

/**
 * Builds a concise single-line declaration signature for brace-delimited
 * languages by collapsing multi-line parameter lists up to the opening `{`.
 */
export function buildBraceSignature(
  lines: readonly string[],
  startIndex: number,
  kind: string
): string {
  if (kind === 'const' || kind === 'let' || kind === 'var' || kind === 'type') {
    const first = lines[startIndex].replace(/\/\/.*$/, '').trim()
    return truncateSignature(stripTrailingBlockOpen(first))
  }

  const parts: string[] = []
  let parenDepth = 0
  let angleDepth = 0
  const maxIndex = Math.min(lines.length, startIndex + MAX_HEADER_SCAN_LINES)

  for (let i = startIndex; i < maxIndex; i += 1) {
    const rawLine = lines[i].replace(/\/\/.*$/, '').trim()
    if (!rawLine) {
      if (parts.length > 0 && parenDepth === 0) break
      continue
    }
    let stopAt = -1
    for (let j = 0; j < rawLine.length; j += 1) {
      const ch = rawLine[j]
      if (ch === '(') parenDepth += 1
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1
      else if (ch === '<') angleDepth += 1
      else if (ch === '>' && angleDepth > 0) angleDepth -= 1
      else if ((ch === '{' || ch === ';') && parenDepth === 0) {
        // Keep inline object return types like `): { ok: boolean } {` when another `{` follows.
        if (ch === '{' && rawLine.indexOf('{', j + 1) !== -1) {
          continue
        }
        stopAt = j
        break
      }
    }
    if (stopAt >= 0) {
      const prefix = rawLine.slice(0, stopAt).trim()
      if (prefix) parts.push(prefix)
      break
    }
    parts.push(rawLine)
    if (
      parenDepth === 0 &&
      angleDepth === 0 &&
      !rawLine.endsWith(',') &&
      !rawLine.endsWith('where') &&
      i + 1 < maxIndex &&
      !lines[i + 1].trimStart().startsWith('{') &&
      !lines[i + 1].trimStart().startsWith('where')
    ) {
      break
    }
  }

  return truncateSignature(parts.join(' '))
}

export function nextNonEmptyLineTrimmed(lines: readonly string[], afterIndex: number): string {
  for (let i = afterIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

export function shouldContinueDeclarationHeader(
  tail: string,
  nextTrimmed: string,
  kind: string,
  sawBrace: boolean
): boolean {
  if (kind === 'type' && (nextTrimmed.startsWith('|') || nextTrimmed.startsWith('&'))) {
    return true
  }
  if (sawBrace) return false
  if (
    tail.endsWith('=') ||
    tail.endsWith('=>') ||
    tail.endsWith(',') ||
    tail.endsWith('|') ||
    tail.endsWith('&') ||
    tail.endsWith(':') ||
    /\bwhere$/.test(tail)
  ) {
    return true
  }
  if (
    nextTrimmed.startsWith('{') ||
    nextTrimmed.startsWith('where') ||
    nextTrimmed.startsWith('|') ||
    nextTrimmed.startsWith('&')
  ) {
    return true
  }
  return false
}
