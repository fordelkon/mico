/**
 * Shared zero-dependency source symbol outline and source-block extractor.
 *
 * Architectural rationale:
 * - Single source of truth shared by workspace snapshot summaries
 *   (`local-context-snapshot.ts`), Read tool auto-outline JumpTables
 *   (`read-tool.ts`), and Wave 2 symbol-level memory staleness verification.
 * - Large source files expose exact 1-based line ranges (`startLine`–`endLine`)
 *   so agents jump directly to target symbols with bounded `Read(offset, limit)`
 *   windows instead of flooding context with whole files.
 * - Layering: lives in `workspace/outline/` as a pure leaf with no imports from
 *   sibling `workspace/` files or upper package layers.
 */

import {
  extractJsonOutline,
  extractMarkdownOutline,
  extractMarkupOutline,
  extractYamlOutline
} from './markup'
import { extractPythonOutline } from './python'
import { extractCssOutline, extractSqlOutline } from './sql-css'
import {
  extractExtendedBraceOutline,
  extractGoOutline,
  extractRustOutline,
  extractShellOutline
} from './systems'
import { extractJsTsExportOutline, extractJsTsOutline } from './ts-js'
import {
  ALL_OUTLINE_EXTENSIONS,
  CODE_SYMBOL_EXTENSIONS,
  isOutlineExtension,
  isOutlineSourceExtension,
  MAX_EXPORT_OUTLINE_SYMBOLS,
  OUTLINE_EXTENSIONS,
  type ExtractSymbolOutlineOptions,
  type SymbolOutlineEntry,
  type SymbolSourceBlock
} from './types'

/**
 * Extracts top-level symbols or structural sections from pre-split `lines` so callers
 * that also inspect header lines avoid splitting large files twice.
 */
function extractSymbolOutlineFromLines(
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
function extractSymbolOutline(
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
 * Extracts the exact 1-based inclusive source block for a named top-level symbol.
 * Used for targeted symbol inspection and symbol-level memory staleness verification.
 */
function extractSymbolSourceBlock(
  content: string,
  ext: string,
  symbolName: string
): SymbolSourceBlock | null {
  if (!content || !symbolName) return null
  if (!CODE_SYMBOL_EXTENSIONS.has(ext.toLowerCase())) return null

  const entries = extractSymbolOutline(content, ext, { includeUnexported: true })
  if (entries.length === 0) return null

  let targetIndex = entries.findIndex((entry) => entry.name === symbolName && entry.kind !== 'impl')
  if (targetIndex === -1) {
    targetIndex = entries.findIndex((entry) => entry.name === symbolName)
  }
  if (targetIndex === -1) return null

  const lines = content.split(/\r?\n/)
  const target = entries[targetIndex]
  const nextEntry = entries[targetIndex + 1]
  const endLine =
    target.endLine ??
    (nextEntry !== undefined ? Math.max(target.startLine, nextEntry.startLine - 1) : lines.length)

  return {
    startLine: target.startLine,
    endLine,
    text: lines.slice(target.startLine - 1, endLine).join('\n')
  }
}

/**
 * Extracts compact export labels (up to 8 symbols) for workspace snapshot tree
 * entries. Projects Python, Go, and Rust directly from `extractSymbolOutline`
 * and preserves JS/TS grouped `export { ... }`, `export *`, and CommonJS labels.
 */
function extractExportOutline(content: string, ext: string): string[] {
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
    for (const entry of extractSymbolOutline(content, '.py', { includeUnexported: false })) {
      add(entry.name)
    }
    return symbols
  }
  if (normalizedExt === '.go') {
    for (const entry of extractSymbolOutline(content, '.go', { includeUnexported: false })) {
      if (entry.kind === 'func') add(entry.name)
    }
    return symbols
  }
  if (normalizedExt === '.rs') {
    for (const entry of extractSymbolOutline(content, '.rs', { includeUnexported: false })) {
      if (entry.kind !== 'impl' && /^pub\s/.test(entry.signature)) add(entry.name)
    }
    return symbols
  }

  extractJsTsExportOutline(content, add)
  return symbols
}

export {
  ALL_OUTLINE_EXTENSIONS,
  extractExportOutline,
  extractSymbolOutline,
  extractSymbolOutlineFromLines,
  extractSymbolSourceBlock,
  isOutlineExtension,
  isOutlineSourceExtension,
  OUTLINE_EXTENSIONS,
  type ExtractSymbolOutlineOptions,
  type SymbolOutlineEntry,
  type SymbolSourceBlock
}
