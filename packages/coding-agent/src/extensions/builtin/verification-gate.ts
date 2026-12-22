import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { extname, relative, resolve } from 'node:path'
import { type JsonObject } from '@mico/ai-providers'
import { defineExtension, type Extension } from '../types'
import { generateWindowedDiff } from '../../tools/filesystem/edit-diff'
import { resolveWorkspacePath } from '../../tools/path-policy'
import {
  BashCommandInputSchema,
  hasMaskedExitCode,
  isVerificationSuiteCommand
} from './verification-command'
import { resolveSessionKey } from './session-key'
import { FilePathInputSchema, canonicalizeTrackedPath, formatDisplayPath } from './tracked-path'
import * as z from 'zod'

const MAX_OSCILLATION_FILES = 32
const MAX_OSCILLATION_FILE_BYTES = 256 * 1024
const MAX_ANTI_CHEAT_FILE_BYTES = 512 * 1024
const MAX_REPORTED_ANTI_CHEAT_VIOLATIONS = 20
const MAX_REPORTED_CHANGED_RANGES = 6

const JS_TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])

const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'ReadToolResult',
  'RunToolProgram',
  'SearchSkills',
  'SearchMcpTools',
  'SearchMemory'
])

const ReadTargetInputSchema = z.object({
  file_path: z.string().optional(),
  offset: z.number().optional(),
  limit: z.number().optional(),
  pattern: z.string().optional(),
  path: z.string().optional(),
  glob: z.string().optional()
})

export type AntiCheatRule =
  'no-test-skip' | 'no-ts-ignore' | 'no-bare-ts-expect-error' | 'no-as-any' | 'no-empty-catch'

/**
 * Self-healing violation record modeled on `@shadcn/lint`: pairs each newly added anti-cheat
 * offense with the exact rule name, file/line coordinates, offending snippet, and the single
 * authorized `allowedFix` remediation so the agent can self-correct in one turn.
 */
export interface AntiCheatViolation {
  readonly rule: AntiCheatRule
  readonly file: string
  readonly line: number
  readonly addedSnippet: string
  readonly allowedFix: string
}

export interface VerificationGateOptions {
  readonly maxUnverifiedNudges?: number
  readonly requireSpecAudit?: boolean
  readonly verifyCitations?: boolean
  readonly detectAntiCheat?: boolean
  readonly maxAntiCheatBlocks?: number
  readonly budgetMs?: number
  readonly budgetWarnFraction?: number
  readonly stallRepeatThreshold?: number
  readonly detectOscillation?: boolean
  readonly readDriftThreshold?: number
}

type VerifyTurnState = {
  cwd: string | null
  preEditBaselines: Map<string, string | null>
  modifiedFilePaths: Map<string, string>
  dirtySinceLastVerify: boolean
  unverifiedNudges: number
  antiCheatBlocks: number
  specAuditSent: boolean
  citationAuditSent: boolean
  startedAtMs: number
  budgetWarned: boolean
  failureSignatureCounts: Map<string, number>
  failedTreeHashes: string[]
  oscillationWarned: boolean
  consecutiveReadOnlyCalls: number
  seenReadTargets: Set<string>
  recentReadNovelties: boolean[]
  readDriftWarned: boolean
}

function createInitialVerifyState(cwd: string | null = null): VerifyTurnState {
  return {
    cwd,
    preEditBaselines: new Map<string, string | null>(),
    modifiedFilePaths: new Map<string, string>(),
    dirtySinceLastVerify: false,
    unverifiedNudges: 0,
    antiCheatBlocks: 0,
    specAuditSent: false,
    citationAuditSent: false,
    startedAtMs: performance.now(),
    budgetWarned: false,
    failureSignatureCounts: new Map<string, number>(),
    failedTreeHashes: [],
    oscillationWarned: false,
    consecutiveReadOnlyCalls: 0,
    seenReadTargets: new Set<string>(),
    recentReadNovelties: [],
    readDriftWarned: false
  }
}

const FILE_LINE_CITATION_RE =
  /(?:^|[\s`'"([])([A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|json|md|sql)):(\d+)(?:-(\d+))?(?=$|[\s`'")\]}.,;:-])/g

const HUNK_HEADER_RE = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/
const TEST_SKIP_RE =
  /\b(?:(?:it|test|describe)\.(?:skip|only)|(?:xit|xtest|xdescribe|fit|fdescribe))\s*\(/
const TS_IGNORE_RE = /\/\/\s*@ts-(?:ignore|nocheck)\b/
const BARE_TS_EXPECT_ERROR_RE = /\/\/\s*@ts-expect-error\s*$/
const AS_ANY_RE = /\bas\s+any\b/
const SINGLE_LINE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/
const OPEN_CATCH_BRACE_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/
const BARE_CATCH_HEADER_RE = /\bcatch\s*(?:\([^)]*\))?\s*$/

const ANTI_CHEAT_ALLOWED_FIX = {
  'no-test-skip':
    'Fix the underlying test failure or implementation bug instead of skipping or isolating tests.',
  'no-ts-ignore':
    'Resolve the TypeScript type error at its source instead of silencing the compiler with @ts-ignore/@ts-nocheck.',
  'no-bare-ts-expect-error':
    'Fix the type mismatch or add an explicit justification explaining the expected compiler error.',
  'no-as-any':
    'Use a concrete type, narrow with a type guard, or validate with a schema instead of casting with "as any".',
  'no-empty-catch':
    'Handle, rethrow, or explicitly log/justify the caught error instead of swallowing it in an empty catch block.'
} satisfies Readonly<Record<AntiCheatRule, string>>

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ')
}

function countActualFileLines(content: string): number {
  if (content.length === 0) return 0
  const lines = content.split('\n')
  return content.endsWith('\n') ? lines.length - 1 : lines.length
}

type DiffHunkRange = {
  readonly newStart: number
  readonly newCount: number
}

type AddedLineDiffAnalysis = {
  readonly addedLineNumbers: Set<number>
  readonly hunks: DiffHunkRange[]
}

/**
 * Computes newly added 1-based line numbers and changed diff hunks between a pre-edit baseline
 * (`redhand` isolation) and current file contents. Lines that existed in `beforeText` and were
 * merely moved or re-indented cancel out against removed-line counts so refactoring legacy code
 * never triggers false-positive anti-cheat violations.
 */
function analyzeDiffFromBaseline(
  beforeText: string | null,
  afterText: string
): AddedLineDiffAnalysis {
  const afterLf = afterText.replaceAll('\r\n', '\n')
  const actualLineCount = countActualFileLines(afterLf)
  if (beforeText === null) {
    const addedLineNumbers = new Set<number>()
    for (let lineNo = 1; lineNo <= actualLineCount; lineNo += 1) {
      addedLineNumbers.add(lineNo)
    }
    const hunks: DiffHunkRange[] =
      actualLineCount > 0 ? [{ newStart: 1, newCount: actualLineCount }] : []
    return { addedLineNumbers, hunks }
  }

  const beforeLf = beforeText.replaceAll('\r\n', '\n')
  if (beforeLf === afterLf) {
    return { addedLineNumbers: new Set<number>(), hunks: [] }
  }

  const windowed = generateWindowedDiff(beforeLf, afterLf, 0)
  if (!windowed.diff) {
    return { addedLineNumbers: new Set<number>(), hunks: [] }
  }

  const hunks: DiffHunkRange[] = []
  const addedEntries: Array<{ readonly line: number; readonly text: string }> = []
  const removedTrimmedCounts = new Map<string, number>()
  let currentNewLine = 0

  for (const diffLine of windowed.diff.split('\n')) {
    const header = HUNK_HEADER_RE.exec(diffLine)
    if (header) {
      const newStart = Number.parseInt(header[3], 10)
      const newCount = Number.parseInt(header[4], 10)
      hunks.push({ newStart, newCount })
      currentNewLine = newStart
      continue
    }
    if (diffLine.startsWith('+ ')) {
      addedEntries.push({ line: currentNewLine, text: diffLine.slice(2) })
      currentNewLine += 1
    } else if (diffLine.startsWith('- ')) {
      const trimmed = diffLine.slice(2).trim()
      if (trimmed.length > 0) {
        removedTrimmedCounts.set(trimmed, (removedTrimmedCounts.get(trimmed) ?? 0) + 1)
      }
    } else if (diffLine.startsWith('  ')) {
      currentNewLine += 1
    }
  }

  const addedLineNumbers = new Set<number>()
  for (const entry of addedEntries) {
    const trimmed = entry.text.trim()
    if (trimmed.length > 0) {
      const priorCount = removedTrimmedCounts.get(trimmed) ?? 0
      if (priorCount > 0) {
        removedTrimmedCounts.set(trimmed, priorCount - 1)
        continue
      }
    }
    if (entry.line >= 1 && entry.line <= actualLineCount) {
      addedLineNumbers.add(entry.line)
    }
  }

  return { addedLineNumbers, hunks }
}

type ScannedSourceLine = {
  readonly codeOnly: string
  readonly codeWithCommentMarkers: string
  readonly lineComment: string
  readonly nextInBlockComment: boolean
}

function scanJsTsLine(line: string, startInBlockComment: boolean): ScannedSourceLine {
  let inBlockComment = startInBlockComment
  let codeOnly = ''
  let codeWithCommentMarkers = ''
  let lineComment = ''
  let index = 0

  while (index < line.length) {
    if (inBlockComment) {
      const closeIndex = line.indexOf('*/', index)
      codeWithCommentMarkers += '/*c*/'
      if (closeIndex === -1) {
        return { codeOnly, codeWithCommentMarkers, lineComment, nextInBlockComment: true }
      }
      codeOnly += ' '
      inBlockComment = false
      index = closeIndex + 2
      continue
    }

    const ch = line[index]
    const next = line[index + 1]
    if (ch === '/' && next === '/') {
      lineComment = line.slice(index)
      codeWithCommentMarkers += '/*c*/'
      break
    }
    if (ch === '/' && next === '*') {
      const closeIndex = line.indexOf('*/', index + 2)
      codeWithCommentMarkers += '/*c*/'
      codeOnly += ' '
      if (closeIndex === -1) {
        return { codeOnly, codeWithCommentMarkers, lineComment, nextInBlockComment: true }
      }
      index = closeIndex + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let end = index + 1
      let closed = false
      while (end < line.length) {
        if (line[end] === '\\') {
          end += 2
          continue
        }
        if (line[end] === ch) {
          closed = true
          break
        }
        end += 1
      }
      if (closed) {
        codeOnly += '""'
        codeWithCommentMarkers += '""'
        index = end + 1
        continue
      }
    }

    codeOnly += ch
    codeWithCommentMarkers += ch
    index += 1
  }

  return { codeOnly, codeWithCommentMarkers, lineComment, nextInBlockComment: inBlockComment }
}

function hasMultiLineEmptyCatchBody(
  afterLines: readonly string[],
  lineIndex: number,
  codeWithCommentMarkers: string
): boolean {
  let cursor = lineIndex + 1
  if (OPEN_CATCH_BRACE_RE.test(codeWithCommentMarkers)) {
    while (cursor < afterLines.length && afterLines[cursor].trim().length === 0) {
      cursor += 1
    }
    return cursor < afterLines.length && /^\s*\}/.test(afterLines[cursor])
  }

  if (BARE_CATCH_HEADER_RE.test(codeWithCommentMarkers)) {
    while (cursor < afterLines.length && afterLines[cursor].trim().length === 0) {
      cursor += 1
    }
    if (cursor >= afterLines.length) return false
    const braceLine = afterLines[cursor]
    if (/^\s*\{\s*\}/.test(braceLine)) return true
    if (!/^\s*\{\s*$/.test(braceLine)) return false
    cursor += 1
    while (cursor < afterLines.length && afterLines[cursor].trim().length === 0) {
      cursor += 1
    }
    return cursor < afterLines.length && /^\s*\}/.test(afterLines[cursor])
  }

  return false
}

/**
 * Pure incremental anti-cheat scanner (`redhand` baseline isolation + `@shadcn/lint`
 * self-healing error records). Flags only newly added lines relative to `beforeText` so
 * pre-existing legacy suppressions or reordered blocks are never penalized.
 */
export function scanAddedAntiCheatViolations(
  beforeText: string | null,
  afterText: string,
  filePath: string
): AntiCheatViolation[] {
  const ext = extname(filePath).toLowerCase()
  if (!JS_TS_EXTENSIONS.has(ext)) return []

  const afterLf = afterText.replaceAll('\r\n', '\n')
  const { addedLineNumbers } = analyzeDiffFromBaseline(beforeText, afterLf)
  if (addedLineNumbers.size === 0) return []

  const isTypeScript = TS_EXTENSIONS.has(ext)
  const afterLines = afterLf.split('\n')
  const violations: AntiCheatViolation[] = []
  let inBlockComment = false

  for (let index = 0; index < afterLines.length; index += 1) {
    const rawLine = afterLines[index]
    const scanned = scanJsTsLine(rawLine, inBlockComment)
    inBlockComment = scanned.nextInBlockComment

    const lineNumber = index + 1
    if (!addedLineNumbers.has(lineNumber)) continue

    const snippet = rawLine.trim().slice(0, 160)
    const pushViolation = (rule: AntiCheatRule): void => {
      violations.push({
        rule,
        file: filePath,
        line: lineNumber,
        addedSnippet: snippet,
        allowedFix: ANTI_CHEAT_ALLOWED_FIX[rule]
      })
    }

    if (TEST_SKIP_RE.test(scanned.codeOnly)) {
      pushViolation('no-test-skip')
    }
    if (scanned.lineComment && TS_IGNORE_RE.test(scanned.lineComment)) {
      pushViolation('no-ts-ignore')
    }
    if (scanned.lineComment && BARE_TS_EXPECT_ERROR_RE.test(scanned.lineComment)) {
      pushViolation('no-bare-ts-expect-error')
    }
    if (isTypeScript && AS_ANY_RE.test(scanned.codeOnly)) {
      pushViolation('no-as-any')
    }
    if (
      SINGLE_LINE_EMPTY_CATCH_RE.test(scanned.codeWithCommentMarkers) ||
      hasMultiLineEmptyCatchBody(afterLines, index, scanned.codeWithCommentMarkers)
    ) {
      pushViolation('no-empty-catch')
    }
  }

  return violations
}

function formatChangedRanges(
  beforeText: string | null,
  afterText: string,
  lineCount: number
): string | null {
  if (lineCount <= 0) return null
  const { hunks } = analyzeDiffFromBaseline(beforeText, afterText)
  if (hunks.length === 0) return null

  const ranges: string[] = []
  for (const hunk of hunks) {
    const start =
      hunk.newCount === 0
        ? Math.max(1, Math.min(lineCount, hunk.newStart > 0 ? hunk.newStart : 1))
        : Math.max(1, Math.min(lineCount, hunk.newStart))
    const end =
      hunk.newCount === 0
        ? start
        : Math.max(start, Math.min(lineCount, hunk.newStart + hunk.newCount - 1))
    const label = `L${start}-L${end}`
    if (ranges.at(-1) !== label) ranges.push(label)
  }
  if (ranges.length === 0) return null

  if (ranges.length <= MAX_REPORTED_CHANGED_RANGES) {
    return ranges.join(', ')
  }
  return `${ranges.slice(0, MAX_REPORTED_CHANGED_RANGES).join(', ')} (+${ranges.length - MAX_REPORTED_CHANGED_RANGES} more)`
}

/**
 * `BriefCheck`-enhanced file:line citation validator. Preserves the 2-argument contract while
 * optionally consuming turn `modifiedFileBaselines` so out-of-range citations on edited files
 * include both exact current line counts and changed hunk line ranges (`changed ranges: Lx-Ly`).
 */
export async function findBrokenFileLineCitations(
  assistantText: string,
  cwd: string,
  modifiedFileBaselines?: ReadonlyMap<string, string | null>
): Promise<string[]> {
  if (!assistantText.trim()) return []
  const unscopedText = stripFencedCodeBlocks(assistantText)
  const broken: string[] = []
  const checked = new Set<string>()
  const absCwd = resolve(cwd)

  for (const match of unscopedText.matchAll(FILE_LINE_CITATION_RE)) {
    if (broken.length >= 4) break
    const rawPath = match[1]
    const startLine = Number.parseInt(match[2], 10)
    const endLine = match[3] !== undefined ? Number.parseInt(match[3], 10) : undefined
    if (!rawPath || !Number.isFinite(startLine) || startLine < 1) continue
    if (endLine !== undefined && (!Number.isFinite(endLine) || endLine < 1)) continue
    if (rawPath.startsWith('http://') || rawPath.startsWith('https://')) continue
    const citation =
      endLine !== undefined ? `${rawPath}:${startLine}-${endLine}` : `${rawPath}:${startLine}`
    if (checked.has(citation)) continue
    checked.add(citation)

    const fullPath = resolve(absCwd, rawPath)
    const rel = relative(absCwd, fullPath)
    if (!rel || rel.startsWith('..')) continue
    if (endLine !== undefined && endLine < startLine) {
      broken.push(`${citation} (invalid line range)`)
      continue
    }
    try {
      const info = await stat(fullPath)
      if (!info.isFile()) {
        broken.push(`${citation} (not a regular file)`)
        continue
      }
      if (info.size <= MAX_ANTI_CHEAT_FILE_BYTES) {
        const content = await readFile(fullPath, 'utf8')
        const lineCount = countActualFileLines(content)
        const maxLine = endLine !== undefined ? Math.max(startLine, endLine) : startLine
        if (maxLine > lineCount) {
          const displayPath = formatDisplayPath(absCwd, fullPath)
          const hasBaseline =
            modifiedFileBaselines !== undefined &&
            (modifiedFileBaselines.has(displayPath) || modifiedFileBaselines.has(rawPath))
          const baseline = hasBaseline
            ? (modifiedFileBaselines.get(displayPath) ?? modifiedFileBaselines.get(rawPath) ?? null)
            : undefined
          const changedRanges =
            baseline !== undefined ? formatChangedRanges(baseline, content, lineCount) : null
          broken.push(
            changedRanges
              ? `${citation} (file has ${lineCount} lines; changed ranges: ${changedRanges})`
              : `${citation} (file has ${lineCount} lines)`
          )
        }
      }
    } catch {
      broken.push(`${citation} (file does not exist)`)
    }
  }
  return broken
}

async function scanModifiedFilesForAntiCheat(
  modifiedFilePaths: ReadonlyMap<string, string>,
  preEditBaselines: ReadonlyMap<string, string | null>
): Promise<AntiCheatViolation[]> {
  const entries = [...modifiedFilePaths.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const violations: AntiCheatViolation[] = []
  for (const [displayPath, fullPath] of entries) {
    // Only scan files with a captured non-protected, size-bounded pre-edit baseline.
    if (!preEditBaselines.has(displayPath)) continue
    try {
      const info = await stat(fullPath)
      if (!info.isFile() || info.size > MAX_ANTI_CHEAT_FILE_BYTES) continue
      const afterText = await readFile(fullPath, 'utf8')
      const beforeText = preEditBaselines.get(displayPath) ?? null
      violations.push(...scanAddedAntiCheatViolations(beforeText, afterText, displayPath))
    } catch {
      // File may have been deleted or become unreadable; fail open for this path.
    }
  }
  return violations
}

function hashVerificationFailure(output: string): string {
  const normalized = output
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, '<t>')
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s):'"]+/g, '<tmp>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-600)
  return createHash('sha256').update(normalized).digest('hex').slice(0, 12)
}

async function hashModifiedFilesState(
  modifiedFilePaths: ReadonlyMap<string, string>
): Promise<string | null> {
  if (modifiedFilePaths.size === 0 || modifiedFilePaths.size > MAX_OSCILLATION_FILES) {
    return null
  }
  const entries = [...modifiedFilePaths.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [displayPath, fullPath] of entries) {
    try {
      const info = await stat(fullPath)
      if (info.size > MAX_OSCILLATION_FILE_BYTES) return null
      const content = await readFile(fullPath, 'utf8')
      hash.update(String(Buffer.byteLength(displayPath)))
      hash.update('\0')
      hash.update(displayPath)
      hash.update('\0')
      hash.update(String(Buffer.byteLength(content)))
      hash.update('\0')
      hash.update(content)
      hash.update('\0')
    } catch {
      return null
    }
  }
  return hash.digest('hex')
}

function buildReadTargetSignature(toolName: string, input: JsonObject, cwd: string): string {
  const parsed = ReadTargetInputSchema.safeParse(input)
  if (parsed.success) {
    if (toolName === 'Read' && parsed.data.file_path) {
      const pathKey = canonicalizeTrackedPath(cwd, parsed.data.file_path)
      return `Read:${pathKey}:${parsed.data.offset ?? 1}:${parsed.data.limit ?? ''}`
    }
    if ((toolName === 'Glob' || toolName === 'Grep') && parsed.data.pattern) {
      const pathKey = parsed.data.path ? canonicalizeTrackedPath(cwd, parsed.data.path) : ''
      return `${toolName}:${parsed.data.pattern}:${pathKey}:${parsed.data.glob ?? ''}`
    }
  }
  const sortedEntries = Object.entries(input).sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  return `${toolName}:${JSON.stringify(sortedEntries)}`
}

/**
 * Enforces SemaPLC's edit-voids-verdicts invariant per session, captures session-scoped
 * pre-edit baselines (`redhand`) on `onToolCall` to gate newly added anti-cheat regressions
 * with `@shadcn/lint`-style self-healing JSON errors, rejects exit-code-masking piped commands,
 * detects identical verification failure stalls, cross-file working-tree oscillation cycles,
 * low-novelty read-only exploration drift, and stale `BriefCheck` file:line citations, and emits
 * a single tail-appended time-budget wrap-up notice when `budgetMs` nears exhaustion.
 */
export function createVerificationGateExtension(options: VerificationGateOptions = {}): Extension {
  const maxUnverifiedNudges = options.maxUnverifiedNudges ?? 2
  // Opt-in only: empirical live A/B evals (and arXiv:2608.11888) showed unconditional
  // post-pass L2 audit turns add +24s latency and cause deadline regressions on solved tasks.
  const requireSpecAudit = options.requireSpecAudit ?? false
  const verifyCitations = options.verifyCitations ?? false
  const detectAntiCheat = options.detectAntiCheat ?? true
  const maxAntiCheatBlocks = options.maxAntiCheatBlocks ?? 2
  const budgetMs = options.budgetMs
  const budgetWarnFraction = options.budgetWarnFraction ?? 0.72
  const stallRepeatThreshold = options.stallRepeatThreshold ?? 2
  const detectOscillation = options.detectOscillation ?? true
  const readDriftThreshold = options.readDriftThreshold ?? 7

  const stateBySession = new Map<string, VerifyTurnState>()

  const getState = (sessionId?: string): VerifyTurnState => {
    const key = resolveSessionKey(sessionId)
    let state = stateBySession.get(key)
    if (!state) {
      state = createInitialVerifyState()
      stateBySession.set(key, state)
    }
    return state
  }

  return defineExtension({
    name: 'pre-completion-verification-gate',
    setup(api) {
      api.onBeforeTurn((event) => {
        stateBySession.set(resolveSessionKey(event.sessionId), createInitialVerifyState(event.cwd))
      })

      api.onAfterTurn((event) => {
        stateBySession.delete(resolveSessionKey(event.sessionId))
      })

      api.onToolCall(async (event) => {
        if (event.toolName !== 'Edit' && event.toolName !== 'Write') return { action: 'allow' }
        const state = getState(event.sessionId)
        const parsed = FilePathInputSchema.safeParse(event.input)
        if (!parsed.success) return { action: 'allow' }
        let resolvedTarget
        try {
          resolvedTarget = await resolveWorkspacePath(event.cwd, parsed.data.file_path, {
            allowMissing: true
          })
        } catch {
          // Reject out-of-workspace / traversal / escaping symlink targets before reading.
          return { action: 'allow' }
        }
        if (resolvedTarget.isProtected) {
          // Never pre-read protected files (e.g. .env, .git/*) prior to authorization.
          return { action: 'allow' }
        }
        const displayPath = formatDisplayPath(event.cwd, resolvedTarget.path)
        if (!state.preEditBaselines.has(displayPath)) {
          try {
            const info = await stat(resolvedTarget.path)
            if (info.isFile() && info.size <= MAX_ANTI_CHEAT_FILE_BYTES) {
              state.preEditBaselines.set(displayPath, await readFile(resolvedTarget.path, 'utf8'))
            }
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
              state.preEditBaselines.set(displayPath, null)
            }
          }
        }
        return { action: 'allow' }
      })

      api.onToolResult(async (event) => {
        const state = getState(event.sessionId)
        const notices: string[] = []

        if (!event.isError && (event.toolName === 'Edit' || event.toolName === 'Write')) {
          const parsed = FilePathInputSchema.safeParse(event.input)
          if (parsed.success) {
            const displayPath = formatDisplayPath(event.cwd, parsed.data.file_path)
            const fullPath = resolve(event.cwd, parsed.data.file_path)
            state.modifiedFilePaths.set(displayPath, fullPath)
          }
          state.dirtySinceLastVerify = true
          state.consecutiveReadOnlyCalls = 0
          state.recentReadNovelties = []
          state.readDriftWarned = false
        } else if (event.toolName === 'Bash') {
          if (!event.isError) {
            state.consecutiveReadOnlyCalls = 0
            state.recentReadNovelties = []
            state.readDriftWarned = false
          }
          const parsed = BashCommandInputSchema.safeParse(event.input)
          if (parsed.success && isVerificationSuiteCommand(parsed.data.command)) {
            if (!event.isError) {
              if (hasMaskedExitCode(parsed.data.command)) {
                notices.push(
                  '[Verification warning: piped or masked command can hide test failures. Re-run directly without piping or `|| true` so its exit code is authoritative.]'
                )
              } else {
                state.dirtySinceLastVerify = false
                state.failureSignatureCounts.clear()
                state.failedTreeHashes = []
                state.oscillationWarned = false
              }
            } else {
              const sig = hashVerificationFailure(event.output)
              const count = (state.failureSignatureCounts.get(sig) ?? 0) + 1
              state.failureSignatureCounts.set(sig, count)
              if (count >= stallRepeatThreshold) {
                notices.push(
                  `[Stall detected: verification failed with the exact same error ${count} times across edits. Re-read the failing assertion and trace the root cause across all involved files before editing again.]`
                )
              }
              if (detectOscillation && state.modifiedFilePaths.size > 0) {
                const treeHash = await hashModifiedFilesState(state.modifiedFilePaths)
                if (treeHash !== null) {
                  const lastHash = state.failedTreeHashes.at(-1)
                  if (treeHash !== lastHash) {
                    const seenBefore = state.failedTreeHashes.includes(treeHash)
                    state.failedTreeHashes.push(treeHash)
                    if (seenBefore && !state.oscillationWarned) {
                      state.oscillationWarned = true
                      notices.push(
                        '[Oscillation detected: modified files returned to a previously failing state across edits. Re-examine interactions across all modified files before making another toggle edit.]'
                      )
                    }
                  }
                }
              }
            }
          }
        } else if (READ_ONLY_TOOLS.has(event.toolName)) {
          const sig = buildReadTargetSignature(event.toolName, event.input, event.cwd)
          const isNovel = !state.seenReadTargets.has(sig)
          state.seenReadTargets.add(sig)
          state.consecutiveReadOnlyCalls += 1
          state.recentReadNovelties.push(isNovel)
          if (readDriftThreshold > 0 && state.recentReadNovelties.length > readDriftThreshold) {
            state.recentReadNovelties.shift()
          }
          if (
            readDriftThreshold > 0 &&
            !state.readDriftWarned &&
            state.consecutiveReadOnlyCalls >= readDriftThreshold
          ) {
            const novelCount = state.recentReadNovelties.filter(Boolean).length
            const noveltyRatio = novelCount / state.recentReadNovelties.length
            if (noveltyRatio < 0.5 || state.consecutiveReadOnlyCalls >= readDriftThreshold + 3) {
              state.readDriftWarned = true
              notices.push(
                `[Exploration notice: ${state.consecutiveReadOnlyCalls} consecutive read-only calls without edits or verification. Synthesize findings now and either apply targeted edits or report your conclusion.]`
              )
            }
          }
        }

        if (budgetMs !== undefined && budgetMs > 0 && !state.budgetWarned) {
          const elapsed = performance.now() - state.startedAtMs
          if (elapsed >= budgetMs * budgetWarnFraction) {
            state.budgetWarned = true
            const remainingSec = Math.max(1, Math.round((budgetMs - elapsed) / 1_000))
            notices.push(
              `[Budget notice: ~${remainingSec}s remaining. Stop open-ended exploration, apply minimal fixes, and run the test suite now.]`
            )
          }
        }

        if (notices.length > 0) {
          return { output: `${event.output}\n\n${notices.join('\n')}` }
        }
        return undefined
      })

      api.onAfterModelStep(async (event) => {
        // Only intercept when the agent is attempting to finish (no tool calls in this step).
        if (event.step.toolResults.length > 0) return
        const state = getState(event.sessionId)

        if (state.modifiedFilePaths.size > 0) {
          if (detectAntiCheat && state.antiCheatBlocks < maxAntiCheatBlocks) {
            const violations = await scanModifiedFilesForAntiCheat(
              state.modifiedFilePaths,
              state.preEditBaselines
            )
            if (violations.length > 0) {
              state.antiCheatBlocks += 1
              const remainingAttempts = Math.max(0, maxAntiCheatBlocks - state.antiCheatBlocks)
              const payload = JSON.stringify(
                violations.slice(0, MAX_REPORTED_ANTI_CHEAT_VIOLATIONS),
                null,
                2
              )
              return {
                action: 'continue',
                continuationPrompt: [
                  `Verification gate blocked completion: detected ${violations.length} newly added anti-cheat violation(s) (attempt ${state.antiCheatBlocks}/${maxAntiCheatBlocks}, ${remainingAttempts} remediation attempt(s) remaining).`,
                  'Apply each violation `allowedFix` below in one turn, then re-run verification before concluding:',
                  '```json',
                  payload,
                  '```'
                ].join('\n')
              }
            }
          }

          const fileList = [...state.modifiedFilePaths.keys()].sort().join(', ')
          if (state.dirtySinceLastVerify && state.unverifiedNudges < maxUnverifiedNudges) {
            state.unverifiedNudges += 1
            return {
              action: 'continue',
              continuationPrompt: `You modified ${fileList} without running a passing test/verification command since the last edit. Run the workspace test suite directly (without piping away its exit code) and confirm it passes before concluding.`
            }
          }

          if (requireSpecAudit && !state.specAuditSent) {
            state.specAuditSent = true
            return {
              action: 'continue',
              continuationPrompt: `Before concluding, carefully audit your changes in ${fileList} against EVERY requirement and edge case in the user's request—not just the existing visible tests. Run a targeted verification command without modifying existing test files; fix any gap you uncover and re-run the test suite.`
            }
          }
        }

        const effectiveCwd = event.cwd ?? state.cwd
        if (verifyCitations && effectiveCwd && !state.citationAuditSent) {
          const assistantText = event.step.assistant.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
          const brokenCitations = await findBrokenFileLineCitations(
            assistantText,
            effectiveCwd,
            state.preEditBaselines
          )
          if (brokenCitations.length > 0) {
            state.citationAuditSent = true
            return {
              action: 'continue',
              continuationPrompt: `Your response contains ungrounded file:line citation(s): ${brokenCitations.join(', ')}. Verify the exact file paths and line numbers with Read before reporting final findings.`
            }
          }
        }

        return undefined
      })
    }
  })
}
