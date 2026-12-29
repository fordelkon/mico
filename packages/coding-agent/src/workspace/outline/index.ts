/**
 * Shared zero-dependency source symbol outline and source-block extractor.
 *
 * Architectural rationale:
 * - Single source of truth shared by workspace snapshot summaries
 *   (`local-context-snapshot.ts`), Read tool auto-outline JumpTables
 *   (`read-tool.ts`), and Wave 2 symbol-level memory staleness verification.
 * - Inspired by `graft` and `agy-fast` large-file JumpTable navigation: large
 *   source files should expose exact 1-based line ranges (`startLine`–`endLine`)
 *   so agents jump directly to target symbols with bounded `Read(offset, limit)`
 *   windows instead of flooding context with whole files.
 * - Layering: lives in `workspace/outline/` with no imports from `harness`,
 *   `runtime`, `models`, `presentation`, `extensions`, or the package root barrel.
 */

export { extractSymbolSourceBlock } from './block-extractor'
export {
  extractExportOutline,
  extractSymbolOutline,
  extractSymbolOutlineFromLines
} from './dispatch'
export {
  ALL_OUTLINE_EXTENSIONS,
  isOutlineExtension,
  isOutlineSourceExtension,
  OUTLINE_EXTENSIONS,
  type ExtractSymbolOutlineOptions,
  type SymbolOutlineEntry,
  type SymbolSourceBlock
} from './types'
