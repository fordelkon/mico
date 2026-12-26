import { extractSymbolOutline } from './dispatch'
import { CODE_SYMBOL_EXTENSIONS, type SymbolSourceBlock } from './types'

/**
 * Extracts the exact 1-based inclusive source block for a named top-level symbol.
 * Used for targeted symbol inspection and symbol-level memory staleness verification.
 */
export function extractSymbolSourceBlock(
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
