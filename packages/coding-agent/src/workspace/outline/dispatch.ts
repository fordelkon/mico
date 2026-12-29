import {
  extractJsonOutline,
  extractMarkdownOutline,
  extractMarkupOutline,
  extractYamlOutline
} from './markup'
import { extractPythonExportOutline, extractPythonOutline } from './python'
import { extractCssOutline, extractSqlOutline } from './sql-css'
import {
  extractExtendedBraceOutline,
  extractGoExportOutline,
  extractGoOutline,
  extractRustExportOutline,
  extractRustOutline,
  extractShellOutline
} from './systems'
import { extractJsTsExportOutline, extractJsTsOutline } from './ts-js'
import {
  ALL_OUTLINE_EXTENSIONS,
  MAX_EXPORT_OUTLINE_SYMBOLS,
  OUTLINE_EXTENSIONS,
  type ExtractSymbolOutlineOptions,
  type SymbolOutlineEntry
} from './types'

/**
 * Extracts top-level symbols or structural sections from pre-split `lines` so callers
 * that also inspect header lines avoid splitting large files twice.
 */
export function extractSymbolOutlineFromLines(
  content: string,
  lines: readonly string[],
  ext: string,
  options: ExtractSymbolOutlineOptions = {}
): SymbolOutlineEntry[] {
  if (!content) return []
  const normalizedExt = ext.toLowerCase()
  if (!ALL_OUTLINE_EXTENSIONS.has(normalizedExt)) return []

  const includeUnexported = options.includeUnexported ?? true
  const maxSymbols = options.maxSymbols
  if (maxSymbols !== undefined && maxSymbols <= 0) return []

  if (normalizedExt === '.py') {
    return extractPythonOutline(lines, maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.go') {
    return extractGoOutline(lines, maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.rs') {
    return extractRustOutline(lines, maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.md' || normalizedExt === '.mdx') {
    return extractMarkdownOutline(lines, maxSymbols)
  }
  if (normalizedExt === '.json') {
    return extractJsonOutline(lines, maxSymbols)
  }
  if (normalizedExt === '.yaml' || normalizedExt === '.yml') {
    return extractYamlOutline(lines, maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.sql') {
    return extractSqlOutline(lines, maxSymbols)
  }
  if (normalizedExt === '.css' || normalizedExt === '.scss') {
    return extractCssOutline(lines, normalizedExt === '.scss', maxSymbols)
  }
  if (normalizedExt === '.html' || normalizedExt === '.vue' || normalizedExt === '.svelte') {
    return extractMarkupOutline(lines, maxSymbols)
  }
  if (
    normalizedExt === '.c' ||
    normalizedExt === '.h' ||
    normalizedExt === '.cpp' ||
    normalizedExt === '.hpp'
  ) {
    return extractExtendedBraceOutline(lines, 'c', maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.java') {
    return extractExtendedBraceOutline(lines, 'java', maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.swift') {
    return extractExtendedBraceOutline(lines, 'swift', maxSymbols, includeUnexported)
  }
  if (normalizedExt === '.sh') {
    return extractShellOutline(lines, maxSymbols, includeUnexported)
  }
  return extractJsTsOutline(content, lines, maxSymbols, includeUnexported)
}

/**
 * Extracts top-level symbols or structural sections with exact 1-based `startLine`
 * and brace/indent/tag-estimated `endLine` across all 15 supported file formats.
 */
export function extractSymbolOutline(
  content: string,
  ext: string,
  options: ExtractSymbolOutlineOptions = {}
): SymbolOutlineEntry[] {
  if (!content) return []
  const normalizedExt = ext.toLowerCase()
  if (!ALL_OUTLINE_EXTENSIONS.has(normalizedExt)) return []
  if (options.maxSymbols !== undefined && options.maxSymbols <= 0) return []
  return extractSymbolOutlineFromLines(content, content.split(/\r?\n/), normalizedExt, options)
}

/**
 * Extracts compact export labels (up to 8 symbols) for workspace snapshot tree
 * entries. Preserves exact signature formatting (`fn name(params)`, `class Name`,
 * grouped `export { ... }`, `export *`, and CommonJS `module.exports`).
 */
export function extractExportOutline(content: string, ext: string): string[] {
  const normalizedExt = ext.toLowerCase()
  if (!OUTLINE_EXTENSIONS.has(normalizedExt)) return []

  const symbols: string[] = []
  const seenLabels = new Set<string>()
  const seenNames = new Set<string>()
  const add = (label: string, symbolName = label): void => {
    if (
      symbols.length >= MAX_EXPORT_OUTLINE_SYMBOLS ||
      seenLabels.has(label) ||
      seenNames.has(symbolName)
    ) {
      return
    }
    seenLabels.add(label)
    seenNames.add(symbolName)
    symbols.push(label)
  }

  if (normalizedExt === '.py') {
    extractPythonExportOutline(content, add)
    return symbols
  }
  if (normalizedExt === '.go') {
    extractGoExportOutline(content, add)
    return symbols
  }
  if (normalizedExt === '.rs') {
    extractRustExportOutline(content, add)
    return symbols
  }

  extractJsTsExportOutline(content, add)
  return symbols
}
