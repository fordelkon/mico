import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import {
  extractSymbolOutlineFromLines,
  isOutlineExtension,
  type SymbolOutlineEntry
} from '../../workspace/outline'
import {
  defineAgentTool,
  emitToolOutputDelta,
  MAX_READ_LINES,
  MAX_WRITE_BYTES,
  type AgentTool
} from '../contract'
import {
  defaultEditOperations,
  defaultReadOperations,
  type ReadOperations,
  type ReadWindowResult
} from '../operations'
import { getLocalReadFullBaseline } from '../operations/filesystem'
import { resolveWorkspacePath } from '../../workspace/fs/path-policy'
import type { FileContentTracker } from './file-content-tracker'

/**
 * Generated lockfiles rejected from unbounded Read calls (`graft` noise guard).
 *
 * Invariant: reading these files without an explicit narrow `limit <= 200`
 * short-circuits before `operations.readWindow` so megabytes of lockfile churn
 * never enter model context. Explicit bounded reads (`limit <= 200`) still
 * pass through verbatim for targeted inspection.
 */
const LOCKFILE_MANIFEST_BY_NAME: ReadonlyArray<readonly [string, string]> = [
  ['pnpm-lock.yaml', 'package.json'],
  ['package-lock.json', 'package.json'],
  ['yarn.lock', 'package.json'],
  ['Cargo.lock', 'Cargo.toml'],
  ['bun.lock', 'package.json'],
  ['composer.lock', 'composer.json'],
  ['poetry.lock', 'pyproject.toml'],
  ['Gemfile.lock', 'Gemfile']
]

const HIGH_NOISE_LOCKFILES: ReadonlySet<string> = new Set(
  LOCKFILE_MANIFEST_BY_NAME.map(([name]) => name)
)

const LOCKFILE_MANIFEST_HINTS: ReadonlyMap<string, { canonical: string; manifest: string }> =
  new Map(
    LOCKFILE_MANIFEST_BY_NAME.map(([canonical, manifest]) => [
      canonical.toLowerCase(),
      { canonical, manifest }
    ])
  )

const MAX_LOCKFILE_DIRECT_READ_LINES = 200

/**
 * Large source-file auto-outline thresholds (`graft` + `agy-fast` + `LaMR`).
 *
 * Invariants:
 * - Auto-outline triggers ONLY when BOTH `offset` and `limit` are omitted on a
 *   supported source extension exceeding `AUTO_OUTLINE_MIN_BYTES` (24 KiB) or
 *   `AUTO_OUTLINE_MIN_LINES` (500 lines) with at least one extracted symbol.
 * - Preserves the first `AUTO_OUTLINE_HEADER_LINES` (40) lines verbatim (bounded
 *   by `AUTO_OUTLINE_MAX_HEADER_BYTES` against single-line minified files) so
 *   imports, module docs, and type headers stay intact (`LaMR` dependency support).
 * - Any explicit `offset` or `limit` bypasses auto-outline completely so
 *   targeted JumpTable follow-ups return exact verbatim source lines.
 */
const AUTO_OUTLINE_MIN_BYTES = 24 * 1024
const AUTO_OUTLINE_MIN_LINES = 500
const AUTO_OUTLINE_HEADER_LINES = 40
const AUTO_OUTLINE_MAX_HEADER_BYTES = 8 * 1024
const AUTO_OUTLINE_MAX_SYMBOLS = 80

const ReadInputSchema = z.strictObject({
  file_path: z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => !value.includes('\0'))
    .describe('Path of the UTF-8 text file inside the workspace; prefer an absolute path.'),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(MAX_READ_LINES).optional()
})
type ReadInput = z.infer<typeof ReadInputSchema>

const ReadOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
  offset: z.number().int(),
  limit: z.number().int(),
  linesReturned: z.number().int(),
  hasMore: z.boolean(),
  nextOffset: z.number().int().optional(),
  mode: z.enum(['full', 'outline', 'lockfile-guard']).optional(),
  totalLines: z.number().int().optional(),
  symbolCount: z.number().int().optional(),
  lockfile: z.string().optional()
})
type ReadOutput = z.infer<typeof ReadOutputSchema>

type ReadToolOptions = {
  operations?: ReadOperations
  contentTracker?: FileContentTracker
}

async function recordReadBaseline(
  tracker: FileContentTracker | undefined,
  canonicalPath: string,
  isLocalOperations: boolean,
  window: ReadWindowResult,
  offset: number,
  signal: AbortSignal,
  revalidate: () => Promise<void>
): Promise<void> {
  if (!tracker || signal.aborted) return
  if (isLocalOperations) {
    const cachedFullBaseline = getLocalReadFullBaseline(window)
    if (cachedFullBaseline !== undefined) {
      tracker.record(canonicalPath, cachedFullBaseline)
      return
    }
    try {
      await revalidate()
      const fileStat = await stat(canonicalPath)
      if (!fileStat.isFile() || fileStat.size > MAX_WRITE_BYTES) return
      // Read via defaultEditOperations so BOM and line endings match Edit/Write CAS byte-for-byte.
      const fullContent = await defaultEditOperations.readFile(canonicalPath)
      tracker.record(canonicalPath, fullContent)
    } catch {
      // Best-effort CAS baseline tracking must never fail an otherwise successful Read.
    }
    return
  }
  if (!window.hasMore && offset === 1) {
    tracker.record(canonicalPath, window.text)
  }
}

function matchHighNoiseLockfile(
  targetPath: string,
  canonicalPath: string
): { canonical: string; manifest: string } | null {
  const targetHit = LOCKFILE_MANIFEST_HINTS.get(basename(targetPath).toLowerCase())
  if (targetHit !== undefined) return targetHit
  return LOCKFILE_MANIFEST_HINTS.get(basename(canonicalPath).toLowerCase()) ?? null
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function formatJumpTableLine(entry: SymbolOutlineEntry): string {
  const range =
    entry.endLine !== undefined && entry.endLine > entry.startLine
      ? `L${entry.startLine}-L${entry.endLine}`
      : `L${entry.startLine}`
  return `${range}  ${entry.signature}`
}

function selectVerbatimHeaderLines(lines: readonly string[]): string[] {
  const maxLines = Math.min(lines.length, AUTO_OUTLINE_HEADER_LINES)
  const selected: string[] = []
  let bytesUsed = 0
  for (let i = 0; i < maxLines; i += 1) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf8') + (i > 0 ? 1 : 0)
    if (bytesUsed + lineBytes > AUTO_OUTLINE_MAX_HEADER_BYTES) break
    selected.push(lines[i])
    bytesUsed += lineBytes
  }
  return selected
}

interface OutlineViewResult {
  output: string
  headerLinesReturned: number
  totalLines: number
  symbolCount: number
}

function tryBuildAutoOutlineView(
  filePath: string,
  ext: string,
  window: ReadWindowResult
): OutlineViewResult | null {
  if (!isOutlineExtension(ext)) return null

  const windowBytes = Buffer.byteLength(window.text, 'utf8')
  const totalLines = window.linesReturned
  const exceedsSizeThreshold =
    window.hasMore || windowBytes > AUTO_OUTLINE_MIN_BYTES || totalLines > AUTO_OUTLINE_MIN_LINES
  if (!exceedsSizeThreshold) return null

  const lines = window.text.split(/\r?\n/)
  const extracted = extractSymbolOutlineFromLines(window.text, lines, ext, {
    maxSymbols: AUTO_OUTLINE_MAX_SYMBOLS + 1,
    includeUnexported: true
  })
  if (extracted.length === 0) return null

  const hasOmittedSymbols = extracted.length > AUTO_OUTLINE_MAX_SYMBOLS
  const displayedSymbols = hasOmittedSymbols
    ? extracted.slice(0, AUTO_OUTLINE_MAX_SYMBOLS)
    : extracted

  const headerLines = selectVerbatimHeaderLines(lines)

  const lineSummary = window.hasMore ? `${totalLines}+ lines` : `${totalLines} lines`
  const byteSummary = window.hasMore
    ? `${formatByteSize(windowBytes)}+ scanned`
    : formatByteSize(windowBytes)
  const scopeNote = window.hasMore ? ` from lines 1-${totalLines}` : ''

  const sections: string[] = [
    `[Outline view: ${filePath} (${lineSummary}, ${byteSummary}) — showing first ${headerLines.length} lines and ${displayedSymbols.length} top-level symbols${scopeNote}.]\nUse Read(file_path, offset, limit) to read a specific symbol or section.`
  ]

  if (headerLines.length > 0) {
    sections.push(
      `[Lines 1-${headerLines.length} (imports & declarations)]\n${headerLines.join('\n')}`
    )
  }

  const jumpLines = displayedSymbols.map(formatJumpTableLine)
  if (hasOmittedSymbols) {
    jumpLines.push(
      `[...additional symbols omitted after first ${AUTO_OUTLINE_MAX_SYMBOLS}; use Grep or Read(file_path, offset, limit) to inspect further.]`
    )
  }
  sections.push(`[Symbol outline (JumpTable)]\n${jumpLines.join('\n')}`)

  if (window.hasMore && window.nextOffset !== undefined) {
    sections.push(
      `[More content available beyond line ${totalLines}. Use Read(file_path, offset=${window.nextOffset}, limit=...) to inspect further sections.]`
    )
  }

  const output = sections.join('\n\n')
  if (!window.hasMore && output.length >= window.text.length) {
    return null
  }

  return {
    output,
    headerLinesReturned: headerLines.length,
    totalLines,
    symbolCount: displayedSymbols.length
  }
}

function createReadTool(options: ReadToolOptions = {}): AgentTool<ReadInput, ReadOutput> {
  const operations = options.operations ?? defaultReadOperations
  const isLocalOperations = options.operations === undefined
  return defineAgentTool({
    name: 'Read',
    description:
      'Read a window of complete UTF-8 lines in the workspace. Use 1-based offset and limit (up to 2,000 lines or 256 KiB). Large source and structured files (code, Markdown, JSON, YAML, SQL, CSS, HTML) read without offset/limit return a header and symbol/section JumpTable; generated lockfiles require Grep or an explicit narrow limit (<= 200).',
    promptSnippet:
      'Read UTF-8 text files in bounded line windows (up to 2,000 lines or 256 KiB per call; auto-outlines large source and structured files when offset/limit are omitted).',
    promptGuidelines: [
      'Prefer Read over Bash (cat/head/tail) for inspecting workspace files.',
      'Read a file before editing or overwriting it, and follow the returned offset or symbol JumpTable line ranges when content is summarized or truncated.'
    ],
    // Pure read with no side effects: always safe to run alongside other reads.
    isConcurrencySafe: () => true,
    operation: ({ file_path }) => ({ kind: 'file-read', path: file_path }),
    inputSchema: ReadInputSchema,
    outputSchema: ReadOutputSchema,
    codeMode: { namespace: 'tools', method: 'read', readOnly: true },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const { file_path } = input
      const hasExplicitOffset = input.offset !== undefined
      const hasExplicitLimit = input.limit !== undefined
      const offset = input.offset ?? 1
      const limit = input.limit ?? MAX_READ_LINES

      const target = await resolveWorkspacePath(context.cwd, file_path)

      const lockfile = matchHighNoiseLockfile(target.path, target.canonical)
      if (lockfile !== null && (!hasExplicitLimit || limit > MAX_LOCKFILE_DIRECT_READ_LINES)) {
        const output = [
          `[Lockfile read blocked: ${file_path}]`,
          `${lockfile.canonical} is a generated lockfile with high token noise and was not loaded into context.`,
          'Instead:',
          `- Read ${lockfile.manifest} for declared dependencies and scripts.`,
          `- Use Grep to search for a specific package name or version inside ${file_path}.`,
          `- If you must inspect raw lockfile lines, call Read with an explicit offset and narrow limit <= ${MAX_LOCKFILE_DIRECT_READ_LINES} (e.g., offset=1, limit=50).`
        ].join('\n')
        emitToolOutputDelta(context, { stream: 'preview', delta: output })
        const details: JsonObject = {
          path: file_path,
          offset,
          limit,
          linesReturned: 0,
          hasMore: true,
          mode: 'lockfile-guard',
          lockfile: lockfile.canonical
        }
        return {
          output,
          details,
          structuredContent: {
            ...details,
            content: output
          }
        }
      }

      const window = await operations.readWindow(
        target.path,
        offset,
        limit,
        context.signal,
        target.revalidate
      )

      await recordReadBaseline(
        options.contentTracker,
        target.canonical,
        isLocalOperations,
        window,
        offset,
        context.signal,
        target.revalidate
      )

      if (!hasExplicitOffset && !hasExplicitLimit) {
        const outline = tryBuildAutoOutlineView(file_path, extname(target.path), window)
        if (outline !== null) {
          emitToolOutputDelta(context, { stream: 'preview', delta: outline.output })
          const details: JsonObject = {
            path: file_path,
            offset: 1,
            limit,
            linesReturned: outline.headerLinesReturned,
            hasMore: window.hasMore || outline.totalLines > outline.headerLinesReturned,
            mode: 'outline',
            totalLines: outline.totalLines,
            symbolCount: outline.symbolCount
          }
          if (window.nextOffset !== undefined) details.nextOffset = window.nextOffset
          return {
            output: outline.output,
            details,
            structuredContent: {
              ...details,
              content: outline.output
            }
          }
        }
      }

      const output =
        window.hasMore && window.nextOffset !== undefined
          ? `${window.text}\n\n[More content available. Use offset=${window.nextOffset}.]`
          : window.text
      emitToolOutputDelta(context, { stream: 'preview', delta: output })
      const details: JsonObject = {
        path: file_path,
        offset,
        limit,
        linesReturned: window.linesReturned,
        hasMore: window.hasMore
      }
      if (window.nextOffset !== undefined) details.nextOffset = window.nextOffset
      return {
        output,
        details,
        structuredContent: {
          ...details,
          content: window.text,
          mode: 'full'
        }
      }
    }
  })
}

export { createReadTool, HIGH_NOISE_LOCKFILES, type ReadToolOptions }
