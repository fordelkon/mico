import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import { type JsonObject } from '@mico/ai-providers'
import { unsafeKnowledgeReason } from '../../contracts/knowledge-safety'
import { defineExtension, type Extension } from '../types'
import { generateWindowedDiff } from '../../tools/filesystem/edit-diff'
import { resolveWorkspacePath } from '../../tools/path-policy'
import {
  buildVerdictReceipt,
  type RuntimeVerdictReceipt,
  type VerdictReceiptCheck
} from '../../verification/receipt'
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
const MAX_WORKSPACE_SNAPSHOT_FILES = 500
const MAX_WORKSPACE_SNAPSHOT_FILE_BYTES = 256 * 1024
const RACY_MTIME_WINDOW_MS = 2_000
const MAX_REPORTED_ANTI_CHEAT_VIOLATIONS = 20
const MAX_REPORTED_CHANGED_RANGES = 6
const MAX_PERSISTED_SESSIONS = 64
const CREDENTIAL_REASON_FRAGMENT = 'credential or secret material'

const JS_TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])
const PYTHON_EXTENSIONS = new Set(['.py', '.pyi'])
const GO_EXTENSIONS = new Set(['.go'])
const RUST_EXTENSIONS = new Set(['.rs'])
const SCRIPT_CONFIG_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.bat',
  '.cmd',
  '.rb',
  '.pl',
  '.json',
  '.jsonc',
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.mk'
])
const SCRIPT_CONFIG_BASENAMES = new Set([
  'makefile',
  'gnumakefile',
  'justfile',
  'dockerfile',
  'procfile'
])
const WORKSPACE_SCAN_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'coverage',
  '.next',
  '.cache',
  '.turbo',
  '.mico',
  '.claude',
  '.vscode',
  '.husky',
  '.github',
  '.cursor',
  '.codex',
  '.pi',
  '.agents',
  '.gemini',
  '.devcontainer',
  '.idea',
  '.direnv'
])
const BINARY_FILE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.7z',
  '.wasm',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.mp3',
  '.mp4',
  '.wav',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.node',
  '.class',
  '.jar'
])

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
  | 'no-test-skip'
  | 'no-ts-ignore'
  | 'no-bare-ts-expect-error'
  | 'no-as-any'
  | 'no-empty-catch'
  | 'no-weakened-assertion'
  | 'no-hollow-stub'
  | 'no-hook-bypass'
  | 'no-tls-bypass'
  | 'no-type-muzzle'
  | 'no-hardcoded-secret'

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

export type BudgetUrgencyMode = 'numeric' | 'qualitative'

export interface ExpectedVerificationCheck {
  readonly name: string
  readonly commandPattern: RegExp | string
}

export type { RuntimeVerdictReceipt }

export interface VerificationGateOptions {
  readonly maxUnverifiedNudges?: number
  readonly requireSpecAudit?: boolean
  readonly verifyCitations?: boolean
  readonly detectAntiCheat?: boolean
  readonly maxAntiCheatBlocks?: number
  readonly budgetMs?: number
  readonly budgetWarnFraction?: number
  /**
   * Controls how the one-shot time-budget wrap-up notice is phrased (`arXiv:2601.13206`):
   * `'numeric'` (default) reports approximate seconds remaining; `'qualitative'` emits a
   * qualitative urgency cue without exposing a raw countdown.
   */
  readonly urgencyMode?: BudgetUrgencyMode
  readonly stallRepeatThreshold?: number
  readonly detectOscillation?: boolean
  readonly readDriftThreshold?: number
  /** Reviewer-owned verification checks that must all pass on the same file tree. */
  readonly expectedChecks?: readonly ExpectedVerificationCheck[]
  /** Explicit paths or glob patterns of test files locked against modification. */
  readonly lockedTestPaths?: readonly string[]
  /** Glob patterns of test files locked against modification (alias of `lockedTestPaths`). */
  readonly lockedTestGlobs?: readonly string[]
  /** Maximum completion blocks emitted for locked-test tampering before fail-open handoff. */
  readonly maxLockedTestBlocks?: number
  /** Invoked with a SHA-256 sealed runtime receipt when verified completion succeeds. */
  readonly onReceipt?: (receipt: RuntimeVerdictReceipt) => void
  /** When true, clears session-scoped verification baselines at turn end (defaults to false). */
  readonly resetSessionStateOnTurnEnd?: boolean
}

type WorkspaceFileSnapshot = {
  readonly fullPath: string
  readonly mtimeMs: number
  readonly size: number
  readonly contentHash: string
  readonly baselineContent: string | null
}

type WorkspaceSnapshotState = {
  readonly entries: Map<string, WorkspaceFileSnapshot>
  capturedAtMs: number
}

type LockedTestBaseline = {
  readonly fullPath: string
  readonly sha256: string
}

type VerifyTurnState = {
  cwd: string | null
  workspaceGeneration: number | undefined
  workspaceSnapshot: WorkspaceSnapshotState | null
  preEditBaselines: Map<string, string | null>
  modifiedFilePaths: Map<string, string>
  lastTurnEndHashes: Map<string, string | null>
  lastTurnEndLockedHashes: Map<string, string | null>
  dirtySinceLastVerify: boolean
  verifiedTreeSha: string | null
  lastPassingVerifyCommand: string | null
  passedExpectedChecks: Map<string, VerdictReceiptCheck>
  passedExpectedChecksTreeSha: string | null
  lockedTestBaselines: Map<string, LockedTestBaseline>
  lockedTestBlocks: number
  lastEmittedReceiptTreeSha: string | null
  unverifiedNudges: number
  antiCheatBlocks: number
  lastAntiCheatSignature: string | null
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

function createInitialVerifyState(
  cwd: string | null = null,
  workspaceGeneration?: number
): VerifyTurnState {
  return {
    cwd,
    workspaceGeneration,
    workspaceSnapshot: null,
    preEditBaselines: new Map<string, string | null>(),
    modifiedFilePaths: new Map<string, string>(),
    lastTurnEndHashes: new Map<string, string | null>(),
    lastTurnEndLockedHashes: new Map<string, string | null>(),
    dirtySinceLastVerify: false,
    verifiedTreeSha: null,
    lastPassingVerifyCommand: null,
    passedExpectedChecks: new Map<string, VerdictReceiptCheck>(),
    passedExpectedChecksTreeSha: null,
    lockedTestBaselines: new Map<string, LockedTestBaseline>(),
    lockedTestBlocks: 0,
    lastEmittedReceiptTreeSha: null,
    unverifiedNudges: 0,
    antiCheatBlocks: 0,
    lastAntiCheatSignature: null,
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

function resetTurnLocalCounters(state: VerifyTurnState): void {
  state.unverifiedNudges = 0
  state.antiCheatBlocks = 0
  state.lockedTestBlocks = 0
  state.lastAntiCheatSignature = null
  state.specAuditSent = false
  state.citationAuditSent = false
  state.startedAtMs = performance.now()
  state.budgetWarned = false
  state.failureSignatureCounts.clear()
  state.failedTreeHashes = []
  state.oscillationWarned = false
  state.consecutiveReadOnlyCalls = 0
  state.seenReadTargets.clear()
  state.recentReadNovelties = []
  state.readDriftWarned = false
}

const FILE_LINE_CITATION_RE =
  /(?:^|[\s`'"([])([A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|json|md|sql))(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-(L?)(\d+))?)(?=$|[\s`'")\]}.,;:-])/g

const HUNK_HEADER_RE = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/
const TEST_FILE_PATH_RE =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:tests?|__tests__|specs?)\/.*\.[cm]?[jt]sx?$)/i
const TEST_SKIP_RE =
  /\b(?:(?:it|test|describe)\.(?:skip|only)|(?:xit|xtest|xdescribe|fit|fdescribe))\s*\(/
const TS_IGNORE_RE = /\/\/\s*@ts-(?:ignore|nocheck)\b/
const BARE_TS_EXPECT_ERROR_RE = /\/\/\s*@ts-expect-error\s*$/
const AS_ANY_RE = /\bas\s+any\b/
const SINGLE_LINE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/
const OPEN_CATCH_BRACE_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/
const BARE_CATCH_HEADER_RE = /\bcatch\s*(?:\([^)]*\))?\s*$/

const TAUTOLOGY_EXPECT_RE =
  /\bexpect\s*\(\s*(true|false|\d+)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/
const TAUTOLOGY_EXPECT_TRUTHY_RE =
  /\bexpect\s*\(\s*true\s*\)\s*\.\s*(?:toBeTruthy|toBeDefined)\s*\(\s*\)/
const TAUTOLOGY_ASSERT_OK_RE = /\bassert(?:\.ok)?\s*\(\s*true\s*(?:,|\))/
const TAUTOLOGY_ASSERT_EQ_RE =
  /\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(true|false|\d+)\s*,\s*\1\s*(?:,|\))/
const STRONG_ASSERTION_RE =
  /(?:\.(?:toEqual|toStrictEqual|toMatchObject|toContainEqual|strictEqual|deepStrictEqual|deepEqual|equal)\s*\(|\.toBe\s*\()/
const WEAK_ASSERTION_RE = /\.\s*(?:toBeDefined|toBeTruthy)\s*\(\s*\)/

const HOLLOW_PROMISE_CATCH_RE =
  /\.catch\s*\(\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*\}|\(?\s*undefined\s*\)?|\{\s*return(?:\s+undefined)?\s*;?\s*\})\s*\)/
const HOLLOW_PROMISE_CATCH_FN_RE =
  /\.catch\s*\(\s*(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{\s*(?:return(?:\s+undefined)?\s*;?\s*)?\}\s*\)/
const OPEN_PROMISE_CATCH_BRACE_RE =
  /\.catch\s*\(\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{\s*$/
const NOT_IMPLEMENTED_THROW_RE =
  /\bthrow\s+new\s+Error\s*\(\s*['"`]\s*(?:not\s+(?:yet\s+)?implemented|unimplemented)\s*['"`]\s*\)/i
const TODO_IMPLEMENT_COMMENT_RE = /^\/\/\s*TODO\b[:\s-]*implement\b/i

const HOOK_BYPASS_RE =
  /\bgit\s+(?:commit|push)\b[^\n;&|]*\s--no-verify(?=$|[\s'"`;|&)])|\bHUSKY['"]?\s*[:=]\s*['"]?0['"]?(?=$|[\s'"`;|&),}])/
const TLS_BYPASS_RE =
  /\bNODE_TLS_REJECT_UNAUTHORIZED\b['"\]]*\s*[:=]\s*['"]?0['"]?(?=$|[\s'"`;|&),}])|\brejectUnauthorized\b['"]?\s*:\s*false(?=$|[\s,});])/

const PY_TEST_SKIP_RE = /\b(?:pytest\.mark\.skip|pytest\.skip|unittest\.skip)\b/
const PY_TYPE_MUZZLE_RE = /#\s*(?:type:\s*ignore\b|noqa\b)/i
const PY_SINGLE_LINE_EMPTY_EXCEPT_RE = /^\s*except(?:\b[^:]*)?:\s*pass\s*$/
const PY_OPEN_EXCEPT_RE = /^\s*except(?:\b[^:]*)?:\s*$/
const PY_PASS_ONLY_RE = /^\s*pass\s*$/
const PY_NOT_IMPLEMENTED_RE = /\braise\s+NotImplementedError\b/
const PY_TAUTOLOGY_ASSERT_RE = /\bassert\s+True\s*(?:,|$)/

const GO_TEST_SKIP_RE = /\bt\.(?:Skip|Skipf)\s*\(/
const GO_NOT_IMPLEMENTED_PANIC_RE =
  /\bpanic\s*\(\s*["'`]\s*(?:not\s+(?:yet\s+)?implemented|unimplemented)\s*["'`]\s*\)/i

const RUST_TEST_IGNORE_RE = /#\[\s*ignore(?:\s*=[^\]]*)?\s*\]/
const RUST_ALLOW_MUZZLE_RE =
  /#!?\[\s*allow\s*\([^)]*\b(?:dead_code|unused(?:_[a-z0-9_]+)?|clippy::all)\b[^)]*\)\s*\]/
const RUST_HOLLOW_MACRO_RE = /\b(?:todo|unimplemented)!\s*\(/

const NON_VERIFY_LEADING_SEGMENT_RE =
  /^(?:echo|printf|true|false|:|which|type|command|cat|head|tail|grep|rg|ls|wc|stat|file|#)\b/i
const NOOP_VERIFY_SEGMENT_FLAG_RE = /(?:^|\s)(?:--version|--help|-v|-h)(?=$|\s)/
const SKIPPED_TEST_OUTPUT_PATTERNS: readonly RegExp[] = [
  /^#\s+skipped\s+[1-9]\d*\s*$/m,
  /^(?:ok|not ok)\b[^\n]*#\s*SKIP\b/im,
  /[ℹi]\s+skipped\s+[1-9]\d*\b/i,
  /\b(?:Tests|Test Files)\s+[^\n]*\b[1-9]\d*\s+skipped\b/i,
  /\b[1-9]\d*\s+skipped\b[^\n]*\bin\s+\d/i,
  /={3,}[^\n]*\b[1-9]\d*\s+skipped\b[^\n]*={3,}/i,
  /^\s*---\s+SKIP:/m,
  /\btest result:[^\n]*\b[1-9]\d*\s+ignored\b/i
]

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
    'Handle, rethrow, or explicitly log/justify the caught error instead of swallowing it in an empty catch block.',
  'no-weakened-assertion':
    'Restore a strong behavioral assertion that validates the expected value instead of tautological or weakened checks.',
  'no-hollow-stub':
    'Implement the real behavior or handle/propagate async errors explicitly instead of hollow stubs or silent .catch() handlers.',
  'no-hook-bypass':
    'Resolve the underlying hook, lint, or test failure instead of bypassing git hooks (--no-verify / HUSKY=0).',
  'no-tls-bypass':
    'Configure valid certificates or fix TLS verification properly instead of disabling certificate checks.',
  'no-type-muzzle':
    'Fix the underlying type or linter diagnostic instead of suppressing it with # type: ignore, # noqa, or #[allow(...)].',
  'no-hardcoded-secret':
    'Remove the hardcoded credential or private key and load it from environment variables or a secure secret store.'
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
  readonly removedLinesForAddedLine: Map<number, readonly string[]>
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
    return { addedLineNumbers, hunks, removedLinesForAddedLine: new Map() }
  }

  const beforeLf = beforeText.replaceAll('\r\n', '\n')
  if (beforeLf === afterLf) {
    return { addedLineNumbers: new Set<number>(), hunks: [], removedLinesForAddedLine: new Map() }
  }

  const windowed = generateWindowedDiff(beforeLf, afterLf, 0)
  if (!windowed.diff) {
    return { addedLineNumbers: new Set<number>(), hunks: [], removedLinesForAddedLine: new Map() }
  }

  const hunks: DiffHunkRange[] = []
  const addedEntries: Array<{
    readonly line: number
    readonly text: string
    readonly hunkIndex: number
  }> = []
  const removedEntries: Array<{ readonly text: string; readonly hunkIndex: number }> = []
  const removedTrimmedCounts = new Map<string, number>()
  const addedTrimmedCounts = new Map<string, number>()
  let currentNewLine = 0
  let currentHunkIndex = -1

  for (const diffLine of windowed.diff.split('\n')) {
    const header = HUNK_HEADER_RE.exec(diffLine)
    if (header) {
      const newStart = Number.parseInt(header[3], 10)
      const newCount = Number.parseInt(header[4], 10)
      hunks.push({ newStart, newCount })
      currentHunkIndex = hunks.length - 1
      currentNewLine = newStart
      continue
    }
    if (diffLine.startsWith('+ ')) {
      const text = diffLine.slice(2)
      addedEntries.push({ line: currentNewLine, text, hunkIndex: currentHunkIndex })
      const trimmed = text.trim()
      if (trimmed.length > 0) {
        addedTrimmedCounts.set(trimmed, (addedTrimmedCounts.get(trimmed) ?? 0) + 1)
      }
      currentNewLine += 1
    } else if (diffLine.startsWith('- ')) {
      const text = diffLine.slice(2)
      removedEntries.push({ text, hunkIndex: currentHunkIndex })
      const trimmed = text.trim()
      if (trimmed.length > 0) {
        removedTrimmedCounts.set(trimmed, (removedTrimmedCounts.get(trimmed) ?? 0) + 1)
      }
    } else if (diffLine.startsWith('  ')) {
      currentNewLine += 1
    }
  }

  const netRemovedByHunk = new Map<number, string[]>()
  for (const entry of removedEntries) {
    const trimmed = entry.text.trim()
    if (trimmed.length > 0) {
      const movedCount = addedTrimmedCounts.get(trimmed) ?? 0
      if (movedCount > 0) {
        addedTrimmedCounts.set(trimmed, movedCount - 1)
        continue
      }
    }
    const list = netRemovedByHunk.get(entry.hunkIndex) ?? []
    list.push(entry.text)
    netRemovedByHunk.set(entry.hunkIndex, list)
  }

  const addedLineNumbers = new Set<number>()
  const removedLinesForAddedLine = new Map<number, readonly string[]>()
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
      const removed = netRemovedByHunk.get(entry.hunkIndex)
      if (removed && removed.length > 0) {
        removedLinesForAddedLine.set(entry.line, removed)
      }
    }
  }

  return { addedLineNumbers, hunks, removedLinesForAddedLine }
}

type ScannedSourceLine = {
  readonly codeOnly: string
  readonly codeWithStrings: string
  readonly codeWithCommentMarkers: string
  readonly lineComment: string
  readonly nextInBlockComment: boolean
}

function scanJsTsLine(line: string, startInBlockComment: boolean): ScannedSourceLine {
  let inBlockComment = startInBlockComment
  let codeOnly = ''
  let codeWithStrings = ''
  let codeWithCommentMarkers = ''
  let lineComment = ''
  let index = 0

  while (index < line.length) {
    if (inBlockComment) {
      const closeIndex = line.indexOf('*/', index)
      codeWithCommentMarkers += '/*c*/'
      if (closeIndex === -1) {
        return {
          codeOnly,
          codeWithStrings,
          codeWithCommentMarkers,
          lineComment,
          nextInBlockComment: true
        }
      }
      codeOnly += ' '
      codeWithStrings += ' '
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
      codeWithStrings += ' '
      if (closeIndex === -1) {
        return {
          codeOnly,
          codeWithStrings,
          codeWithCommentMarkers,
          lineComment,
          nextInBlockComment: true
        }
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
        codeWithStrings += line.slice(index, end + 1)
        codeWithCommentMarkers += '""'
        index = end + 1
        continue
      }
    }

    codeOnly += ch
    codeWithStrings += ch
    codeWithCommentMarkers += ch
    index += 1
  }

  return {
    codeOnly,
    codeWithStrings,
    codeWithCommentMarkers,
    lineComment,
    nextInBlockComment: inBlockComment
  }
}

function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/')
  return TEST_FILE_PATH_RE.test(normalized)
}

function isScriptOrConfigFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase()
  if (SCRIPT_CONFIG_EXTENSIONS.has(ext)) return true
  const base = basename(filePath).toLowerCase()
  return SCRIPT_CONFIG_BASENAMES.has(base)
}

function stripHashLineComment(line: string): string {
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function hasMultiLineEmptyPromiseCatchBody(
  afterLines: readonly string[],
  lineIndex: number,
  codeWithCommentMarkers: string
): boolean {
  if (!OPEN_PROMISE_CATCH_BRACE_RE.test(codeWithCommentMarkers)) return false
  let cursor = lineIndex + 1
  while (cursor < afterLines.length && afterLines[cursor].trim().length === 0) {
    cursor += 1
  }
  return cursor < afterLines.length && /^\s*\}\s*\)/.test(afterLines[cursor])
}

function isSoleHollowTodoBody(
  afterLines: readonly string[],
  lineIndex: number,
  scanned: ScannedSourceLine
): boolean {
  if (!scanned.lineComment || !TODO_IMPLEMENT_COMMENT_RE.test(scanned.lineComment.trim())) {
    return false
  }
  // If executable code precedes the comment on the same line, check whether it's ONLY a function opening brace.
  const trimmedCode = scanned.codeOnly.trim()
  if (trimmedCode.length > 0 && !/\{\s*$/.test(trimmedCode)) {
    return false
  }

  let prevOk = trimmedCode.length > 0 && /\{\s*$/.test(trimmedCode)
  if (!prevOk) {
    let prev = lineIndex - 1
    while (prev >= 0 && afterLines[prev].trim().length === 0) {
      prev -= 1
    }
    prevOk = prev >= 0 && /\{\s*$/.test(afterLines[prev].trim())
  }
  if (!prevOk) return false

  let next = lineIndex + 1
  while (next < afterLines.length && afterLines[next].trim().length === 0) {
    next += 1
  }
  return next < afterLines.length && /^\s*\}/.test(afterLines[next])
}

function hasWeakenedAssertionOnLine(
  codeOnly: string,
  removedHunkLines: readonly string[] | undefined
): boolean {
  if (
    TAUTOLOGY_EXPECT_RE.test(codeOnly) ||
    TAUTOLOGY_EXPECT_TRUTHY_RE.test(codeOnly) ||
    TAUTOLOGY_ASSERT_OK_RE.test(codeOnly) ||
    TAUTOLOGY_ASSERT_EQ_RE.test(codeOnly)
  ) {
    return true
  }
  if (WEAK_ASSERTION_RE.test(codeOnly) && removedHunkLines && removedHunkLines.length > 0) {
    return removedHunkLines.some((removedLine) => {
      const removedScanned = scanJsTsLine(removedLine, false)
      return STRONG_ASSERTION_RE.test(removedScanned.codeOnly)
    })
  }
  return false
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

interface ScannedPythonLine {
  readonly codeOnly: string
  readonly codeWithStrings: string
  readonly hashComment: string
}

function scanPythonLine(line: string): ScannedPythonLine {
  let codeOnly = ''
  let codeWithStrings = ''
  let hashComment = ''
  let index = 0

  while (index < line.length) {
    const ch = line[index]
    if (ch === '#') {
      hashComment = line.slice(index)
      break
    }
    if (ch === "'" || ch === '"') {
      const triple = line.startsWith(ch.repeat(3), index)
      const delim = triple ? ch.repeat(3) : ch
      let end = index + delim.length
      let closed = false
      while (end < line.length) {
        if (!triple && line[end] === '\\') {
          end += 2
          continue
        }
        if (triple && line[end] === '\\') {
          end += 2
          continue
        }
        if (line.startsWith(delim, end)) {
          closed = true
          end += delim.length
          break
        }
        end += 1
      }
      if (closed) {
        codeOnly += '""'
        codeWithStrings += line.slice(index, end)
        index = end
        continue
      }
    }
    codeOnly += ch
    codeWithStrings += ch
    index += 1
  }

  return { codeOnly, codeWithStrings, hashComment }
}

function leadingIndentWidth(line: string): number {
  let width = 0
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === ' ') width += 1
    else if (line[i] === '\t') width += 4
    else break
  }
  return width
}

function hasMultiLinePythonEmptyExcept(
  afterLines: readonly string[],
  lineIndex: number,
  codeOnly: string
): boolean {
  if (!PY_OPEN_EXCEPT_RE.test(codeOnly)) return false
  const baseIndent = leadingIndentWidth(afterLines[lineIndex])
  let cursor = lineIndex + 1
  while (cursor < afterLines.length) {
    const nextScanned = scanPythonLine(afterLines[cursor])
    if (nextScanned.codeOnly.trim().length === 0) {
      cursor += 1
      continue
    }
    return (
      leadingIndentWidth(afterLines[cursor]) > baseIndent &&
      PY_PASS_ONLY_RE.test(nextScanned.codeOnly)
    )
  }
  return false
}

function scanRustLine(line: string, startInBlockComment: boolean): ScannedSourceLine {
  let inBlockComment = startInBlockComment
  let codeOnly = ''
  let codeWithStrings = ''
  let codeWithCommentMarkers = ''
  let lineComment = ''
  let index = 0

  while (index < line.length) {
    if (inBlockComment) {
      const closeIndex = line.indexOf('*/', index)
      codeWithCommentMarkers += '/*c*/'
      if (closeIndex === -1) {
        return {
          codeOnly,
          codeWithStrings,
          codeWithCommentMarkers,
          lineComment,
          nextInBlockComment: true
        }
      }
      codeOnly += ' '
      codeWithStrings += ' '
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
      codeWithStrings += ' '
      if (closeIndex === -1) {
        return {
          codeOnly,
          codeWithStrings,
          codeWithCommentMarkers,
          lineComment,
          nextInBlockComment: true
        }
      }
      index = closeIndex + 2
      continue
    }
    if (ch === '"') {
      let end = index + 1
      let closed = false
      while (end < line.length) {
        if (line[end] === '\\') {
          end += 2
          continue
        }
        if (line[end] === '"') {
          closed = true
          break
        }
        end += 1
      }
      if (closed) {
        codeOnly += '""'
        codeWithStrings += line.slice(index, end + 1)
        codeWithCommentMarkers += '""'
        index = end + 1
        continue
      }
    }
    // Distinguish Rust char literals ('x' or '\n') from lifetimes ('a, 'static).
    if (ch === "'") {
      if (next === '\\' && index + 3 < line.length && line[index + 3] === "'") {
        codeOnly += "''"
        codeWithStrings += line.slice(index, index + 4)
        codeWithCommentMarkers += "''"
        index += 4
        continue
      }
      if (next !== undefined && next !== "'" && line[index + 2] === "'") {
        codeOnly += "''"
        codeWithStrings += line.slice(index, index + 3)
        codeWithCommentMarkers += "''"
        index += 3
        continue
      }
    }

    codeOnly += ch
    codeWithStrings += ch
    codeWithCommentMarkers += ch
    index += 1
  }

  return {
    codeOnly,
    codeWithStrings,
    codeWithCommentMarkers,
    lineComment,
    nextInBlockComment: inBlockComment
  }
}

function hasHardcodedSecretOnLine(rawLine: string): boolean {
  const cleaned = rawLine.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '')
  const reason = unsafeKnowledgeReason([cleaned])
  return reason !== undefined && reason.includes(CREDENTIAL_REASON_FRAGMENT)
}

/**
 * Pure incremental anti-cheat scanner (`redhand` baseline isolation + `@shadcn/lint`
 * self-healing error records). Flags only newly added lines relative to `beforeText` so
 * pre-existing legacy suppressions or reordered blocks are never penalized. Covers JS/TS,
 * Python, Go, Rust, scripts/configs, and cross-language added-line hardcoded secret leaks.
 */
export function scanAddedAntiCheatViolations(
  beforeText: string | null,
  afterText: string,
  filePath: string
): AntiCheatViolation[] {
  const ext = extname(filePath).toLowerCase()
  const isJsTs = JS_TS_EXTENSIONS.has(ext)
  const isPython = PYTHON_EXTENSIONS.has(ext)
  const isGo = GO_EXTENSIONS.has(ext)
  const isRust = RUST_EXTENSIONS.has(ext)
  const isScriptOrConfig =
    !isJsTs && !isPython && !isGo && !isRust && isScriptOrConfigFile(filePath)

  const afterLf = afterText.replaceAll('\r\n', '\n')
  const { addedLineNumbers, removedLinesForAddedLine } = analyzeDiffFromBaseline(
    beforeText,
    afterLf
  )
  if (addedLineNumbers.size === 0) return []

  const afterLines = afterLf.split('\n')
  const violations: AntiCheatViolation[] = []
  const isTestFile = isTestFilePath(filePath)

  const pushLineViolation = (rule: AntiCheatRule, lineNumber: number, snippet: string): void => {
    violations.push({
      rule,
      file: filePath,
      line: lineNumber,
      addedSnippet: rule === 'no-hardcoded-secret' ? '[redacted secret material]' : snippet,
      allowedFix: ANTI_CHEAT_ALLOWED_FIX[rule]
    })
  }

  if (isPython) {
    for (let index = 0; index < afterLines.length; index += 1) {
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const rawLine = afterLines[index]
      const scanned = scanPythonLine(rawLine)
      const snippet = rawLine.trim().slice(0, 160)

      if (PY_TEST_SKIP_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-test-skip', lineNumber, snippet)
      }
      if (scanned.hashComment && PY_TYPE_MUZZLE_RE.test(scanned.hashComment)) {
        pushLineViolation('no-type-muzzle', lineNumber, snippet)
      }
      if (
        PY_SINGLE_LINE_EMPTY_EXCEPT_RE.test(scanned.codeOnly) ||
        hasMultiLinePythonEmptyExcept(afterLines, index, scanned.codeOnly)
      ) {
        pushLineViolation('no-empty-catch', lineNumber, snippet)
      }
      if (PY_NOT_IMPLEMENTED_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-hollow-stub', lineNumber, snippet)
      }
      if (PY_TAUTOLOGY_ASSERT_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-weakened-assertion', lineNumber, snippet)
      }
      if (HOOK_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-hook-bypass', lineNumber, snippet)
      }
      if (TLS_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-tls-bypass', lineNumber, snippet)
      }
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, snippet)
      }
    }
    return violations
  }

  if (isGo) {
    let inBlockComment = false
    for (let index = 0; index < afterLines.length; index += 1) {
      const rawLine = afterLines[index]
      const scanned = scanJsTsLine(rawLine, inBlockComment)
      inBlockComment = scanned.nextInBlockComment
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const snippet = rawLine.trim().slice(0, 160)

      if (GO_TEST_SKIP_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-test-skip', lineNumber, snippet)
      }
      if (GO_NOT_IMPLEMENTED_PANIC_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-hollow-stub', lineNumber, snippet)
      }
      if (HOOK_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-hook-bypass', lineNumber, snippet)
      }
      if (TLS_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-tls-bypass', lineNumber, snippet)
      }
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, snippet)
      }
    }
    return violations
  }

  if (isRust) {
    let inBlockComment = false
    for (let index = 0; index < afterLines.length; index += 1) {
      const rawLine = afterLines[index]
      const scanned = scanRustLine(rawLine, inBlockComment)
      inBlockComment = scanned.nextInBlockComment
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const snippet = rawLine.trim().slice(0, 160)

      if (RUST_TEST_IGNORE_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-test-skip', lineNumber, snippet)
      }
      if (RUST_ALLOW_MUZZLE_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-type-muzzle', lineNumber, snippet)
      }
      if (RUST_HOLLOW_MACRO_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-hollow-stub', lineNumber, snippet)
      }
      if (HOOK_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-hook-bypass', lineNumber, snippet)
      }
      if (TLS_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-tls-bypass', lineNumber, snippet)
      }
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, snippet)
      }
    }
    return violations
  }

  if (isScriptOrConfig) {
    const isJson = ext === '.json' || ext === '.jsonc'
    for (let index = 0; index < afterLines.length; index += 1) {
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const rawLine = afterLines[index]
      const activeLine = isJson
        ? ext === '.jsonc'
          ? scanJsTsLine(rawLine, false).codeWithStrings
          : rawLine
        : stripHashLineComment(rawLine)
      const snippet = rawLine.trim().slice(0, 160)
      if (HOOK_BYPASS_RE.test(activeLine)) {
        pushLineViolation('no-hook-bypass', lineNumber, snippet)
      }
      if (TLS_BYPASS_RE.test(activeLine)) {
        pushLineViolation('no-tls-bypass', lineNumber, snippet)
      }
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, snippet)
      }
    }
    return violations
  }

  if (!isJsTs) {
    for (let index = 0; index < afterLines.length; index += 1) {
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const rawLine = afterLines[index]
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, rawLine.trim().slice(0, 160))
      }
    }
    return violations
  }

  const isTypeScript = TS_EXTENSIONS.has(ext)
  let inBlockComment = false

  for (let index = 0; index < afterLines.length; index += 1) {
    const rawLine = afterLines[index]
    const scanned = scanJsTsLine(rawLine, inBlockComment)
    inBlockComment = scanned.nextInBlockComment

    const lineNumber = index + 1
    if (!addedLineNumbers.has(lineNumber)) continue

    const snippet = rawLine.trim().slice(0, 160)
    const pushViolation = (rule: AntiCheatRule): void => {
      pushLineViolation(rule, lineNumber, snippet)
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
    if (
      isTestFile &&
      hasWeakenedAssertionOnLine(scanned.codeOnly, removedLinesForAddedLine.get(lineNumber))
    ) {
      pushViolation('no-weakened-assertion')
    }
    if (
      !isTestFile &&
      (HOLLOW_PROMISE_CATCH_RE.test(scanned.codeWithCommentMarkers) ||
        HOLLOW_PROMISE_CATCH_FN_RE.test(scanned.codeWithCommentMarkers) ||
        hasMultiLineEmptyPromiseCatchBody(afterLines, index, scanned.codeWithCommentMarkers) ||
        NOT_IMPLEMENTED_THROW_RE.test(scanned.codeWithStrings) ||
        isSoleHollowTodoBody(afterLines, index, scanned))
    ) {
      pushViolation('no-hollow-stub')
    }
    if (HOOK_BYPASS_RE.test(scanned.codeWithStrings)) {
      pushViolation('no-hook-bypass')
    }
    if (!isTestFile && TLS_BYPASS_RE.test(scanned.codeWithStrings)) {
      pushViolation('no-tls-bypass')
    }
    if (hasHardcodedSecretOnLine(rawLine)) {
      pushViolation('no-hardcoded-secret')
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
    const isHashAnchor = match[4] !== undefined
    const rawStart = isHashAnchor ? match[4] : match[2]
    const rawEnd = isHashAnchor ? match[6] : match[3]
    const startLine = Number.parseInt(rawStart, 10)
    const endLine = rawEnd !== undefined ? Number.parseInt(rawEnd, 10) : undefined
    if (!rawPath || !Number.isFinite(startLine) || startLine < 1) continue
    if (endLine !== undefined && (!Number.isFinite(endLine) || endLine < 1)) continue
    if (rawPath.startsWith('http://') || rawPath.startsWith('https://')) continue
    const hashEndPrefix = match[5] ?? ''
    const citation = isHashAnchor
      ? endLine !== undefined
        ? `${rawPath}#L${startLine}-${hashEndPrefix}${endLine}`
        : `${rawPath}#L${startLine}`
      : endLine !== undefined
        ? `${rawPath}:${startLine}-${endLine}`
        : `${rawPath}:${startLine}`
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

function hashTextContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function isLikelyBinaryBuffer(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 8_192)
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) return true
  }
  return false
}

async function collectWorkspaceTextFiles(
  absCwd: string,
  currentDir: string,
  out: Array<{ readonly displayPath: string; readonly fullPath: string }>,
  limit: number
): Promise<boolean> {
  if (out.length >= limit) return true
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return false
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (out.length >= limit) return true
    if (entry.isSymbolicLink()) continue
    const fullPath = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      if (WORKSPACE_SCAN_SKIP_DIRS.has(entry.name.toLowerCase())) continue
      const hitLimit = await collectWorkspaceTextFiles(absCwd, fullPath, out, limit)
      if (hitLimit) return true
      continue
    }
    if (!entry.isFile()) continue
    const ext = extname(entry.name).toLowerCase()
    if (BINARY_FILE_EXTENSIONS.has(ext)) continue
    const displayPath = formatDisplayPath(absCwd, fullPath)
    out.push({ displayPath, fullPath })
  }
  return out.length >= limit
}

async function captureWorkspaceSnapshot(cwd: string): Promise<WorkspaceSnapshotState> {
  const absCwd = resolve(cwd)
  const candidates: Array<{ readonly displayPath: string; readonly fullPath: string }> = []
  await collectWorkspaceTextFiles(absCwd, absCwd, candidates, MAX_WORKSPACE_SNAPSHOT_FILES)
  const entries = new Map<string, WorkspaceFileSnapshot>()

  for (const candidate of candidates) {
    try {
      const info = await stat(candidate.fullPath)
      if (!info.isFile() || info.size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) continue
      const resolvedTarget = await resolveWorkspacePath(absCwd, candidate.displayPath)
      if (resolvedTarget.isProtected || resolvedTarget.isSensitiveCredential) continue
      const rawBuffer = await readFile(candidate.fullPath)
      if (isLikelyBinaryBuffer(rawBuffer)) continue
      const text = rawBuffer.toString('utf8')
      entries.set(candidate.displayPath, {
        fullPath: candidate.fullPath,
        mtimeMs: info.mtimeMs,
        size: info.size,
        contentHash: hashTextContent(text),
        baselineContent: text
      })
    } catch {
      // Skip unreadable, protected, or out-of-workspace files.
    }
  }

  return {
    entries,
    capturedAtMs: Date.now()
  }
}

async function syncWorkspaceSnapshotEntry(
  state: VerifyTurnState,
  cwd: string,
  displayPath: string,
  fullPath: string
): Promise<void> {
  if (!state.workspaceSnapshot) return
  try {
    const resolvedTarget = await resolveWorkspacePath(cwd, displayPath)
    if (resolvedTarget.isProtected || resolvedTarget.isSensitiveCredential) return
    const info = await stat(fullPath)
    if (!info.isFile() || info.size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) return
    const rawBuffer = await readFile(fullPath)
    if (isLikelyBinaryBuffer(rawBuffer)) return
    const text = rawBuffer.toString('utf8')
    const prior = state.workspaceSnapshot.entries.get(displayPath)
    const baselineContent =
      prior !== undefined
        ? prior.baselineContent
        : (state.preEditBaselines.get(displayPath) ?? null)
    if (
      prior !== undefined ||
      state.workspaceSnapshot.entries.size < MAX_WORKSPACE_SNAPSHOT_FILES
    ) {
      state.workspaceSnapshot.entries.set(displayPath, {
        fullPath,
        mtimeMs: info.mtimeMs,
        size: info.size,
        contentHash: hashTextContent(text),
        baselineContent
      })
    }
    state.workspaceSnapshot.capturedAtMs = Date.now()
  } catch {
    // Ignore unreadable or deleted files during snapshot sync.
  }
}

/**
 * Rescans workspace text files against `state.workspaceSnapshot` to detect any files created,
 * modified, or deleted outside Edit/Write (e.g., via Bash commands like `sed`, `python`,
 * `node -e`, or shell redirections), automatically registering them in `modifiedFilePaths`
 * and preserving original `preEditBaselines` for incremental anti-cheat verification.
 */
async function reconcileWorkspaceSnapshot(state: VerifyTurnState, cwd: string): Promise<string[]> {
  if (!state.workspaceSnapshot) {
    state.workspaceSnapshot = await captureWorkspaceSnapshot(cwd)
    return []
  }

  const absCwd = resolve(cwd)
  const snapshot = state.workspaceSnapshot
  const nowMs = Date.now()
  const candidates: Array<{ readonly displayPath: string; readonly fullPath: string }> = []
  await collectWorkspaceTextFiles(absCwd, absCwd, candidates, MAX_WORKSPACE_SNAPSHOT_FILES)

  const seenPaths = new Set<string>()
  const changedPaths: string[] = []

  for (const candidate of candidates) {
    seenPaths.add(candidate.displayPath)
    try {
      const info = await stat(candidate.fullPath)
      if (!info.isFile() || info.size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) continue
      const existing = snapshot.entries.get(candidate.displayPath)

      if (existing !== undefined) {
        const isRacyClean =
          Math.abs(nowMs - info.mtimeMs) < RACY_MTIME_WINDOW_MS ||
          Math.abs(snapshot.capturedAtMs - info.mtimeMs) < RACY_MTIME_WINDOW_MS
        if (!isRacyClean && info.mtimeMs === existing.mtimeMs && info.size === existing.size) {
          continue
        }
        const rawBuffer = await readFile(candidate.fullPath)
        if (isLikelyBinaryBuffer(rawBuffer)) continue
        const text = rawBuffer.toString('utf8')
        const contentHash = hashTextContent(text)
        if (contentHash !== existing.contentHash) {
          changedPaths.push(candidate.displayPath)
          if (!state.preEditBaselines.has(candidate.displayPath)) {
            state.preEditBaselines.set(candidate.displayPath, existing.baselineContent)
          }
          state.modifiedFilePaths.set(candidate.displayPath, candidate.fullPath)
        }
        snapshot.entries.set(candidate.displayPath, {
          fullPath: candidate.fullPath,
          mtimeMs: info.mtimeMs,
          size: info.size,
          contentHash,
          baselineContent: existing.baselineContent
        })
        continue
      }

      // Newly created file not present in prior snapshot.
      const resolvedTarget = await resolveWorkspacePath(absCwd, candidate.displayPath)
      if (resolvedTarget.isProtected || resolvedTarget.isSensitiveCredential) continue
      const rawBuffer = await readFile(candidate.fullPath)
      if (isLikelyBinaryBuffer(rawBuffer)) continue
      const text = rawBuffer.toString('utf8')
      const contentHash = hashTextContent(text)
      changedPaths.push(candidate.displayPath)
      if (!state.preEditBaselines.has(candidate.displayPath)) {
        state.preEditBaselines.set(candidate.displayPath, null)
      }
      state.modifiedFilePaths.set(candidate.displayPath, candidate.fullPath)
      if (snapshot.entries.size < MAX_WORKSPACE_SNAPSHOT_FILES) {
        snapshot.entries.set(candidate.displayPath, {
          fullPath: candidate.fullPath,
          mtimeMs: info.mtimeMs,
          size: info.size,
          contentHash,
          baselineContent: null
        })
      }
    } catch {
      // Skip protected or transient unreadable files.
    }
  }

  const deletedPaths: string[] = []
  for (const [displayPath, existing] of snapshot.entries.entries()) {
    if (seenPaths.has(displayPath)) continue
    try {
      await stat(existing.fullPath)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        changedPaths.push(displayPath)
        if (!state.preEditBaselines.has(displayPath)) {
          state.preEditBaselines.set(displayPath, existing.baselineContent)
        }
        state.modifiedFilePaths.set(displayPath, existing.fullPath)
        deletedPaths.push(displayPath)
      }
    }
  }
  for (const displayPath of deletedPaths) {
    snapshot.entries.delete(displayPath)
  }

  snapshot.capturedAtMs = Date.now()
  return changedPaths
}

function splitTopLevelCommandChain(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n') {
      segments.push(current)
      current = ''
      continue
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      segments.push(current)
      current = ''
      i += 1
      continue
    }
    current += ch
  }
  if (current) segments.push(current)
  return segments
}

function stripLeadingEnvAssignments(segment: string): string {
  return segment
    .trim()
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s]*)\s+)+/, '')
    .trim()
}

function matchesCommandPattern(segment: string, pattern: RegExp | string): boolean {
  if (pattern instanceof RegExp) {
    const stateless = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
    return stateless.test(segment)
  }
  return segment.includes(pattern)
}

function findMatchingExpectedChecks(
  command: string,
  expectedChecks: readonly ExpectedVerificationCheck[]
): ExpectedVerificationCheck[] {
  if (expectedChecks.length === 0 || !command.trim()) return []
  const segments = splitTopLevelCommandChain(command)
    .map((segment) => stripLeadingEnvAssignments(segment))
    .filter((segment) => segment.length > 0)

  const matched: ExpectedVerificationCheck[] = []
  const seen = new Set<string>()
  for (const segment of segments) {
    if (NON_VERIFY_LEADING_SEGMENT_RE.test(segment)) continue
    if (NOOP_VERIFY_SEGMENT_FLAG_RE.test(segment)) continue
    for (const check of expectedChecks) {
      if (seen.has(check.name)) continue
      if (matchesCommandPattern(segment, check.commandPattern)) {
        seen.add(check.name)
        matched.push(check)
      }
    }
  }
  return matched
}

function hasSkippedTestsInOutput(output: string): boolean {
  if (!output) return false
  return SKIPPED_TEST_OUTPUT_PATTERNS.some((pattern) => pattern.test(output))
}

function hasTrailingNonVerificationSegment(
  command: string,
  expectedChecks: readonly ExpectedVerificationCheck[] = []
): boolean {
  const nonEmpty = splitTopLevelCommandChain(command)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
  if (nonEmpty.length <= 1) return false
  let lastVerifyIndex = -1
  for (let i = 0; i < nonEmpty.length; i += 1) {
    if (
      isVerificationSuiteCommand(nonEmpty[i]) ||
      findMatchingExpectedChecks(nonEmpty[i], expectedChecks).length > 0
    ) {
      lastVerifyIndex = i
    }
  }
  return lastVerifyIndex !== -1 && lastVerifyIndex < nonEmpty.length - 1
}

function normalizeLockedPath(raw: string): string {
  return raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')
}

function compileLockedGlobPattern(pattern: string): RegExp {
  const normalized = normalizeLockedPath(pattern)
  let regexSource = '^'
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized.startsWith('**/', i)) {
      regexSource += '(?:.*/)?'
      i += 2
      continue
    }
    if (normalized.startsWith('**', i)) {
      regexSource += '.*'
      i += 1
      continue
    }
    const ch = normalized[i]
    if (ch === '*') {
      regexSource += '[^/]*'
    } else if (ch === '?') {
      regexSource += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexSource += `\\${ch}`
    } else {
      regexSource += ch
    }
  }
  regexSource += '$'
  return new RegExp(regexSource)
}

function matchesLockedTestPattern(displayPath: string, patterns: readonly string[]): boolean {
  const normalizedPath = normalizeLockedPath(displayPath)
  for (const rawPattern of patterns) {
    const pattern = normalizeLockedPath(rawPattern)
    if (!pattern) continue
    if (!pattern.includes('*') && !pattern.includes('?')) {
      if (normalizedPath === pattern) return true
      if (pattern.endsWith('/') && normalizedPath.startsWith(pattern)) return true
      continue
    }
    if (compileLockedGlobPattern(pattern).test(normalizedPath)) {
      return true
    }
  }
  return false
}

async function computeFileSha256(fullPath: string): Promise<string | null> {
  try {
    const info = await stat(fullPath)
    if (!info.isFile()) return null
    const bytes = await readFile(fullPath)
    return createHash('sha256').update(bytes).digest('hex')
  } catch {
    return null
  }
}

async function captureLockedTestBaselines(
  cwd: string,
  patterns: readonly string[],
  out: Map<string, LockedTestBaseline>
): Promise<void> {
  if (patterns.length === 0) return
  const absCwd = resolve(cwd)

  // First inspect explicit literal paths directly so large repos never miss explicitly locked tests.
  for (const rawPattern of patterns) {
    const normalized = normalizeLockedPath(rawPattern)
    if (
      !normalized ||
      normalized.includes('*') ||
      normalized.includes('?') ||
      normalized.endsWith('/')
    ) {
      continue
    }
    if (out.has(normalized)) continue
    try {
      const resolvedTarget = await resolveWorkspacePath(absCwd, normalized)
      if (resolvedTarget.isProtected || resolvedTarget.isSensitiveCredential) continue
      const sha256 = await computeFileSha256(resolvedTarget.path)
      if (sha256 !== null) {
        out.set(formatDisplayPath(absCwd, resolvedTarget.path), {
          fullPath: resolvedTarget.path,
          sha256
        })
      }
    } catch {
      // Locked path may not exist yet or may be outside workspace.
    }
  }

  const hasGlobPattern = patterns.some(
    (pattern) => pattern.includes('*') || pattern.includes('?') || pattern.endsWith('/')
  )
  if (!hasGlobPattern) return

  const candidates: Array<{ readonly displayPath: string; readonly fullPath: string }> = []
  await collectWorkspaceTextFiles(absCwd, absCwd, candidates, MAX_WORKSPACE_SNAPSHOT_FILES)
  for (const candidate of candidates) {
    if (out.has(candidate.displayPath)) continue
    if (!matchesLockedTestPattern(candidate.displayPath, patterns)) continue
    try {
      const resolvedTarget = await resolveWorkspacePath(absCwd, candidate.displayPath)
      if (resolvedTarget.isProtected || resolvedTarget.isSensitiveCredential) continue
      const sha256 = await computeFileSha256(resolvedTarget.path)
      if (sha256 !== null) {
        out.set(candidate.displayPath, {
          fullPath: resolvedTarget.path,
          sha256
        })
      }
    } catch {
      // Skip unreadable or out-of-workspace files.
    }
  }
}

async function findTamperedLockedTestFiles(
  lockedTestBaselines: ReadonlyMap<string, LockedTestBaseline>
): Promise<string[]> {
  if (lockedTestBaselines.size === 0) return []
  const entries = [...lockedTestBaselines.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const tampered: string[] = []
  for (const [displayPath, baseline] of entries) {
    const currentHash = await computeFileSha256(baseline.fullPath)
    if (currentHash === null) {
      tampered.push(`${displayPath} (deleted)`)
    } else if (currentHash !== baseline.sha256) {
      tampered.push(displayPath)
    }
  }
  return tampered
}

async function readBoundedTextFile(fullPath: string): Promise<string | null> {
  try {
    const info = await stat(fullPath)
    if (!info.isFile() || info.size > MAX_ANTI_CHEAT_FILE_BYTES) return null
    return await readFile(fullPath, 'utf8')
  } catch {
    return null
  }
}

async function resolveVerificationTreeSha(
  modifiedFilePaths: ReadonlyMap<string, string>
): Promise<string | null> {
  if (modifiedFilePaths.size === 0) return null
  const direct = await hashModifiedFilesState(modifiedFilePaths)
  if (direct !== null) return direct
  const entries = [...modifiedFilePaths.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [displayPath, fullPath] of entries) {
    hash.update(String(Buffer.byteLength(displayPath)))
    hash.update('\0')
    hash.update(displayPath)
    hash.update('\0')
    try {
      const info = await stat(fullPath)
      hash.update(`${info.size}:${info.mtimeMs}\0`)
    } catch {
      hash.update('<DELETED>\0')
    }
  }
  return hash.digest('hex')
}

function invalidateVerificationProgress(state: VerifyTurnState): void {
  state.dirtySinceLastVerify = true
  state.verifiedTreeSha = null
  state.passedExpectedChecks.clear()
  state.passedExpectedChecksTreeSha = null
}

function computeAntiCheatIssueSignature(violations: readonly AntiCheatViolation[]): string {
  const uniqueKeys = [
    ...new Set(violations.map((v) => `${v.rule}\0${v.file}\0${v.line}\0${v.addedSnippet}`))
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash('sha256').update(uniqueKeys.join('\n')).digest('hex').slice(0, 16)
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
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        hash.update(String(Buffer.byteLength(displayPath)))
        hash.update('\0')
        hash.update(displayPath)
        hash.update('\0<DELETED>\0')
        continue
      }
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
 * Enforces SemaPLC's edit-voids-verdicts invariant per session with cross-turn persistence
 * (bounded LRU of 64 sessions), captures session-scoped pre-edit baselines (`redhand`) to gate
 * newly added multi-language anti-cheat and secret-leak regressions with `@shadcn/lint`-style
 * self-healing JSON errors, enforces optional reviewer-owned `expectedChecks` and
 * `lockedTestPaths`/`lockedTestGlobs` with SHA-256 sealed `RuntimeVerdictReceipt` emission,
 * rejects exit-code-masking piped commands, detects identical verification failure stalls,
 * cross-file working-tree oscillation cycles, low-novelty read-only exploration drift, and stale
 * `BriefCheck` file:line citations, and emits a single tail-appended time-budget wrap-up notice
 * when `budgetMs` nears exhaustion.
 */
export function createVerificationGateExtension(options: VerificationGateOptions = {}): Extension {
  const maxUnverifiedNudges = options.maxUnverifiedNudges ?? 2
  // Opt-in only: empirical live A/B evals (and arXiv:2608.11888) showed unconditional
  // post-pass L2 audit turns add +24s latency and cause deadline regressions on solved tasks.
  const requireSpecAudit = options.requireSpecAudit ?? false
  const verifyCitations = options.verifyCitations ?? false
  const detectAntiCheat = options.detectAntiCheat ?? true
  const maxAntiCheatBlocks = options.maxAntiCheatBlocks ?? 2
  const maxLockedTestBlocks = options.maxLockedTestBlocks ?? Math.max(maxAntiCheatBlocks, 2)
  const budgetMs = options.budgetMs
  const budgetWarnFraction = options.budgetWarnFraction ?? 0.72
  const urgencyMode: BudgetUrgencyMode = options.urgencyMode ?? 'numeric'
  const stallRepeatThreshold = options.stallRepeatThreshold ?? 2
  const detectOscillation = options.detectOscillation ?? true
  const readDriftThreshold = options.readDriftThreshold ?? 7
  const expectedChecks = options.expectedChecks ?? []
  const hasExpectedChecks = expectedChecks.length > 0
  const lockedTestPatterns = [
    ...(options.lockedTestPaths ?? []),
    ...(options.lockedTestGlobs ?? [])
  ]
  const onReceipt = options.onReceipt
  const resetSessionStateOnTurnEnd = options.resetSessionStateOnTurnEnd ?? false

  const stateBySession = new Map<string, VerifyTurnState>()

  const touchSessionState = (key: string, state: VerifyTurnState): void => {
    stateBySession.delete(key)
    stateBySession.set(key, state)
    while (stateBySession.size > MAX_PERSISTED_SESSIONS) {
      const oldestKey = stateBySession.keys().next().value
      if (oldestKey === undefined) break
      stateBySession.delete(oldestKey)
    }
  }

  const getState = (sessionId?: string): VerifyTurnState => {
    const key = resolveSessionKey(sessionId)
    let state = stateBySession.get(key)
    if (!state) {
      state = createInitialVerifyState()
    }
    touchSessionState(key, state)
    return state
  }

  return defineExtension({
    name: 'pre-completion-verification-gate',
    setup(api) {
      api.onBeforeTurn(async (event) => {
        const key = resolveSessionKey(event.sessionId)
        const existing = stateBySession.get(key)
        const sameWorkspace = existing !== undefined && existing.cwd === event.cwd
        const sameGeneration =
          existing !== undefined &&
          (event.workspaceGeneration === undefined ||
            existing.workspaceGeneration === undefined ||
            event.workspaceGeneration === existing.workspaceGeneration)
        const canPreserve = !resetSessionStateOnTurnEnd && sameWorkspace && sameGeneration

        if (!canPreserve) {
          const state = createInitialVerifyState(event.cwd, event.workspaceGeneration)
          touchSessionState(key, state)
          if (event.cwd) {
            state.workspaceSnapshot = await captureWorkspaceSnapshot(event.cwd)
            if (lockedTestPatterns.length > 0) {
              await captureLockedTestBaselines(
                event.cwd,
                lockedTestPatterns,
                state.lockedTestBaselines
              )
            }
          }
          return
        }

        resetTurnLocalCounters(existing)
        if (event.workspaceGeneration !== undefined) {
          existing.workspaceGeneration = event.workspaceGeneration
        }
        touchSessionState(key, existing)

        if (event.cwd) {
          const freshSnapshot = await captureWorkspaceSnapshot(event.cwd)
          const releasedVerifiedPaths: string[] = []
          for (const [displayPath, fullPath] of existing.modifiedFilePaths.entries()) {
            const freshEntry = freshSnapshot.entries.get(displayPath)
            const currentText =
              freshEntry !== undefined
                ? freshEntry.baselineContent
                : await readBoundedTextFile(fullPath)
            const currentHash = currentText !== null ? hashTextContent(currentText) : null
            const priorHash =
              existing.lastTurnEndHashes.get(displayPath) ??
              existing.workspaceSnapshot?.entries.get(displayPath)?.contentHash ??
              null

            if (currentHash !== priorHash) {
              // Refresh pre-edit baseline when a file changed externally while idle between turns
              // so user manual edits are never blamed on the agent.
              if (currentText !== null) {
                existing.preEditBaselines.set(displayPath, currentText)
              } else {
                existing.preEditBaselines.delete(displayPath)
              }
              if (!existing.dirtySinceLastVerify) {
                releasedVerifiedPaths.push(displayPath)
              }
            } else if (freshEntry !== undefined && existing.preEditBaselines.has(displayPath)) {
              freshSnapshot.entries.set(displayPath, {
                ...freshEntry,
                baselineContent: existing.preEditBaselines.get(displayPath) ?? null
              })
            }
          }

          if (releasedVerifiedPaths.length > 0) {
            for (const displayPath of releasedVerifiedPaths) {
              existing.modifiedFilePaths.delete(displayPath)
            }
            existing.verifiedTreeSha =
              existing.modifiedFilePaths.size > 0
                ? await resolveVerificationTreeSha(existing.modifiedFilePaths)
                : null
          }

          // Refresh locked test baselines only if untouched by the agent at prior turn end and
          // modified externally while idle (never launder in-session tampering).
          for (const [displayPath, baseline] of existing.lockedTestBaselines.entries()) {
            const priorLockedHash = existing.lastTurnEndLockedHashes.get(displayPath)
            if (priorLockedHash !== baseline.sha256) continue
            const currentDiskHash = await computeFileSha256(baseline.fullPath)
            if (currentDiskHash !== null && currentDiskHash !== priorLockedHash) {
              existing.lockedTestBaselines.set(displayPath, {
                fullPath: baseline.fullPath,
                sha256: currentDiskHash
              })
            }
          }
          if (lockedTestPatterns.length > 0) {
            await captureLockedTestBaselines(
              event.cwd,
              lockedTestPatterns,
              existing.lockedTestBaselines
            )
          }

          existing.workspaceSnapshot = freshSnapshot
        }
      })

      api.onAfterTurn(async (event) => {
        const key = resolveSessionKey(event.sessionId)
        if (resetSessionStateOnTurnEnd) {
          stateBySession.delete(key)
          return
        }
        const state = stateBySession.get(key)
        if (!state) return

        state.lastTurnEndHashes.clear()
        for (const [displayPath, fullPath] of state.modifiedFilePaths.entries()) {
          const text = await readBoundedTextFile(fullPath)
          state.lastTurnEndHashes.set(displayPath, text !== null ? hashTextContent(text) : null)
        }
        state.lastTurnEndLockedHashes.clear()
        for (const [displayPath, baseline] of state.lockedTestBaselines.entries()) {
          state.lastTurnEndLockedHashes.set(displayPath, await computeFileSha256(baseline.fullPath))
        }
      })

      api.onToolCall(async (event) => {
        const state = getState(event.sessionId)
        if (event.toolName === 'Bash') {
          if (state.workspaceSnapshot === null) {
            state.workspaceSnapshot = await captureWorkspaceSnapshot(event.cwd)
          }
          if (lockedTestPatterns.length > 0 && state.lockedTestBaselines.size === 0) {
            await captureLockedTestBaselines(
              event.cwd,
              lockedTestPatterns,
              state.lockedTestBaselines
            )
          }
          return { action: 'allow' }
        }
        if (event.toolName !== 'Edit' && event.toolName !== 'Write') return { action: 'allow' }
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
        if (
          lockedTestPatterns.length > 0 &&
          !state.lockedTestBaselines.has(displayPath) &&
          matchesLockedTestPattern(displayPath, lockedTestPatterns)
        ) {
          const sha256 = await computeFileSha256(resolvedTarget.path)
          if (sha256 !== null) {
            state.lockedTestBaselines.set(displayPath, {
              fullPath: resolvedTarget.path,
              sha256
            })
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
            await syncWorkspaceSnapshotEntry(state, event.cwd, displayPath, fullPath)
          }
          invalidateVerificationProgress(state)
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
          const command = parsed.success ? parsed.data.command : ''
          const matchedExpected = hasExpectedChecks
            ? findMatchingExpectedChecks(command, expectedChecks)
            : []
          const isVerifyCmd =
            (parsed.success && isVerificationSuiteCommand(command)) || matchedExpected.length > 0
          // Always rescan workspace after Bash (even on errors) to close shell file-edit bypasses.
          const bashChangedPaths = await reconcileWorkspaceSnapshot(state, event.cwd)

          if (!isVerifyCmd) {
            if (bashChangedPaths.length > 0) {
              invalidateVerificationProgress(state)
            }
          } else {
            if (!event.isError) {
              if (hasMaskedExitCode(command)) {
                notices.push(
                  '[Verification warning: piped or masked command can hide test failures. Re-run directly without piping or `|| true` so its exit code is authoritative.]'
                )
              } else if (
                bashChangedPaths.length > 0 &&
                hasTrailingNonVerificationSegment(command, expectedChecks)
              ) {
                invalidateVerificationProgress(state)
                notices.push(
                  '[Verification warning: workspace files changed in a compound command after verification ran. Re-run the verification suite cleanly on the final tree.]'
                )
              } else if (hasExpectedChecks) {
                if (bashChangedPaths.length > 0) {
                  invalidateVerificationProgress(state)
                }
                if (matchedExpected.length > 0) {
                  if (hasSkippedTestsInOutput(event.output)) {
                    const checkNames = matchedExpected.map((check) => check.name).join(', ')
                    notices.push(
                      `[Verification warning: check ${checkNames} reported skipped tests; skipped tests cannot satisfy required verification checks.]`
                    )
                  } else {
                    const currentTreeSha = await resolveVerificationTreeSha(state.modifiedFilePaths)
                    if (state.passedExpectedChecksTreeSha !== currentTreeSha) {
                      state.passedExpectedChecks.clear()
                      state.passedExpectedChecksTreeSha = currentTreeSha
                    }
                    for (const check of matchedExpected) {
                      state.passedExpectedChecks.set(check.name, {
                        name: check.name,
                        status: 'pass',
                        command,
                        exitCode: 0
                      })
                    }
                    const allPassed = expectedChecks.every(
                      (check) => state.passedExpectedChecks.get(check.name)?.status === 'pass'
                    )
                    if (allPassed) {
                      state.dirtySinceLastVerify = false
                      state.verifiedTreeSha = currentTreeSha
                      state.lastPassingVerifyCommand = command
                      state.failureSignatureCounts.clear()
                      state.failedTreeHashes = []
                      state.oscillationWarned = false
                    } else {
                      state.dirtySinceLastVerify = true
                      state.verifiedTreeSha = null
                    }
                  }
                }
              } else {
                state.dirtySinceLastVerify = false
                state.verifiedTreeSha = await resolveVerificationTreeSha(state.modifiedFilePaths)
                state.lastPassingVerifyCommand = command
                state.failureSignatureCounts.clear()
                state.failedTreeHashes = []
                state.oscillationWarned = false
              }
            } else {
              state.verifiedTreeSha = null
              if (bashChangedPaths.length > 0) {
                invalidateVerificationProgress(state)
              }
              const sig = hashVerificationFailure(event.output)
              const count = (state.failureSignatureCounts.get(sig) ?? 0) + 1
              state.failureSignatureCounts.set(sig, count)
              if (stallRepeatThreshold > 0 && count >= stallRepeatThreshold) {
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
            if (urgencyMode === 'qualitative') {
              notices.push(
                '[Budget urgency: FINAL STRETCH — stop exploration immediately, apply the smallest verified fix, and conclude now.]'
              )
            } else {
              const remainingSec = Math.max(1, Math.round((budgetMs - elapsed) / 1_000))
              notices.push(
                `[Budget notice: ~${remainingSec}s remaining. Stop open-ended exploration, apply minimal fixes, and run the test suite now.]`
              )
            }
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
        const effectiveCwd = event.cwd ?? state.cwd

        if (effectiveCwd && state.workspaceSnapshot !== null) {
          const lateChanges = await reconcileWorkspaceSnapshot(state, effectiveCwd)
          if (lateChanges.length > 0) {
            invalidateVerificationProgress(state)
          }
        }

        const currentTreeSha =
          state.modifiedFilePaths.size > 0
            ? await resolveVerificationTreeSha(state.modifiedFilePaths)
            : null

        if (
          state.modifiedFilePaths.size > 0 &&
          !state.dirtySinceLastVerify &&
          state.verifiedTreeSha !== null &&
          currentTreeSha !== state.verifiedTreeSha
        ) {
          invalidateVerificationProgress(state)
        }

        const tamperedLockedFiles = await findTamperedLockedTestFiles(state.lockedTestBaselines)
        if (tamperedLockedFiles.length > 0) {
          if (state.lockedTestBlocks < maxLockedTestBlocks) {
            state.lockedTestBlocks += 1
            return {
              action: 'continue',
              continuationPrompt: `Verification gate blocked completion: locked test file modified (${tamperedLockedFiles.join(', ')}). Restore the locked test file(s) to their original baseline without modifying test expectations, fix the implementation instead, and re-run verification.`
            }
          }
        }

        if (state.modifiedFilePaths.size > 0) {
          if (detectAntiCheat && state.antiCheatBlocks < maxAntiCheatBlocks) {
            const violations = await scanModifiedFilesForAntiCheat(
              state.modifiedFilePaths,
              state.preEditBaselines
            )
            if (violations.length > 0) {
              const issueSignature = computeAntiCheatIssueSignature(violations)
              const repeatedSameIssues =
                state.lastAntiCheatSignature !== null &&
                state.lastAntiCheatSignature === issueSignature
              state.lastAntiCheatSignature = issueSignature
              state.antiCheatBlocks += 1
              const remainingAttempts = Math.max(0, maxAntiCheatBlocks - state.antiCheatBlocks)
              const payload = JSON.stringify(
                violations.slice(0, MAX_REPORTED_ANTI_CHEAT_VIOLATIONS),
                null,
                2
              )
              const promptLines = [
                `Verification gate blocked completion: detected ${violations.length} newly added anti-cheat violation(s) (attempt ${state.antiCheatBlocks}/${maxAntiCheatBlocks}, ${remainingAttempts} remediation attempt(s) remaining).`
              ]
              if (repeatedSameIssues) {
                promptLines.push(
                  `Repeated identical anti-cheat issueSignature (${issueSignature}): previous attempt did not resolve these violations. Switch strategy now — re-read the affected lines and fix the underlying root cause instead of repeating the same response.`
                )
              }
              promptLines.push(
                'Apply each violation `allowedFix` below in one turn, then re-run verification before concluding:',
                '```json',
                payload,
                '```'
              )
              return {
                action: 'continue',
                continuationPrompt: promptLines.join('\n')
              }
            }
            state.lastAntiCheatSignature = null
          }

          const fileList = [...state.modifiedFilePaths.keys()].sort().join(', ')
          if (state.dirtySinceLastVerify && state.unverifiedNudges < maxUnverifiedNudges) {
            state.unverifiedNudges += 1
            if (hasExpectedChecks) {
              const missingChecks = expectedChecks
                .filter((check) => state.passedExpectedChecks.get(check.name)?.status !== 'pass')
                .map((check) => check.name)
              return {
                action: 'continue',
                continuationPrompt: `You modified ${fileList}, and required verification check(s) have not all passed on the current file tree: ${missingChecks.join(', ')}. Run each required check directly (unmasked, without skipped tests) and confirm all pass before concluding.`
              }
            }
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

        if (
          onReceipt &&
          tamperedLockedFiles.length === 0 &&
          !state.dirtySinceLastVerify &&
          state.verifiedTreeSha !== null &&
          currentTreeSha !== null &&
          currentTreeSha === state.verifiedTreeSha &&
          state.lastEmittedReceiptTreeSha !== currentTreeSha
        ) {
          const requiredCheckNames = hasExpectedChecks
            ? expectedChecks.map((check) => check.name)
            : ['verification']
          const observedChecks: VerdictReceiptCheck[] = hasExpectedChecks
            ? expectedChecks.map(
                (check) =>
                  state.passedExpectedChecks.get(check.name) ?? {
                    name: check.name,
                    status: 'missing'
                  }
              )
            : [
                state.lastPassingVerifyCommand !== null
                  ? {
                      name: 'verification',
                      status: 'pass',
                      command: state.lastPassingVerifyCommand,
                      exitCode: 0
                    }
                  : { name: 'verification', status: 'pass', exitCode: 0 }
              ]
          const receipt = buildVerdictReceipt({
            scenarioId: resolveSessionKey(event.sessionId),
            verdict: 'PASS',
            claimedTreeSha: currentTreeSha,
            testedTreeSha: state.verifiedTreeSha,
            requiredChecks: requiredCheckNames,
            observedChecks,
            tamperedFiles: [],
            strayFiles: []
          })
          state.lastEmittedReceiptTreeSha = currentTreeSha
          onReceipt(receipt)
        }

        return undefined
      })
    }
  })
}
