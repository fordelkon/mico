import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import type { TelemetryContext, TelemetrySpanEnd, TelemetrySpanStart } from '@mico/agent-core'
import {
  isProviderFinish,
  type ChatProvider,
  type JsonObject,
  type ProviderUsage,
  type ThinkingSelection
} from '@mico/ai-providers'
import * as z from 'zod'
import { defineExtension, type Extension } from '../extensions/types'
import { generateWindowedDiff } from '../tools/edit-diff'
import { resolveWorkspacePath } from '../tools/path-policy'

const DEFAULT_SESSION_KEY = '__default__'
const MAX_SNAPSHOT_SESSIONS = 64
const MAX_OUTLINE_FILE_BYTES = 64 * 1024
const MAX_OUTLINE_SYMBOLS_PER_FILE = 8
const OUTLINE_TRUNCATION_SUFFIX = ', …'
const MAX_OSCILLATION_FILES = 32
const MAX_OSCILLATION_FILE_BYTES = 256 * 1024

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

const IGNORED_SNAPSHOT_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'build',
  'vendor'
])

const OUTLINE_EXTENSIONS = new Set([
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

// Strict real verification commands — intentionally excludes bare `node -e` probes so ad-hoc
// snippets never clear Edit-Voids-Verdicts without running an actual test/lint/build command.
const VERIFY_SUITE_CMD_PATTERN =
  /\b(?:node\s+--test|(?:pnpm|npm|yarn|bun)\b[^\n;&|]*\b(?:test|lint|typecheck|check|build)\b|vitest|jest|pytest|mocha|ava|mypy|ruff|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet|build)|tsc\b|eslint|oxlint|make\s+(?:test|check))\b/i

const NON_VERIFY_LEADING_CMD_RE =
  /^(?:echo|printf|true|false|:|which|type|command|cat|head|tail|grep|rg|ls|wc|stat|file|#)\b/i
const NOOP_VERIFY_FLAG_RE = /(?:^|\s)(?:--version|--help|-v|-h)(?=$|\s)/
const NODE_INLINE_EVAL_FLAG_RE = /(?:^|\s)(?:-e|--eval|-p|--print|-c|--check)(?=$|\s|=)/
const DIRECT_NODE_TEST_FILE_RE =
  /^node(?:\s+(?:--[a-z0-9-]+(?:=\S+)?|-[a-df-oq-z]+))*\s+["']?[^\s"']+\.(?:test|spec)\.[cm]?[jt]sx?["']?(?=$|\s)/i

const PackageScriptsSchema = z.object({
  scripts: z.record(z.string(), z.string()).optional()
})

const EditResultDetailsSchema = z.object({
  diff: z.string().optional(),
  matchMode: z.enum(['exact', 'fuzzy']).optional(),
  firstChangedLine: z.number().optional()
})

const FilePathInputSchema = z.object({
  file_path: z.string().min(1)
})

const BashCommandInputSchema = z.object({
  command: z.string().min(1)
})

const ReadTargetInputSchema = z.object({
  file_path: z.string().optional(),
  offset: z.number().optional(),
  limit: z.number().optional(),
  pattern: z.string().optional(),
  path: z.string().optional(),
  glob: z.string().optional()
})

const SpecCriticResponseSchema = z.object({
  verdict: z.enum(['PASS', 'GAP']),
  gaps: z
    .array(
      z.object({
        requirement: z.string().min(1),
        file: z.string().min(1),
        defect: z.string().min(1)
      })
    )
    .default([])
})

interface LocalContextSnapshotOptions {
  readonly maxChars?: number
  readonly maxDepth?: number
  readonly maxEntries?: number
  readonly includeGitStatus?: boolean
  readonly includeSymbolOutlines?: boolean
}

interface EditFeedbackAndBreakerOptions {
  readonly includeWindowedDiff?: boolean
  readonly maxDiffChars?: number
  readonly maxConsecutiveFailures?: number
}

interface VerificationGateOptions {
  readonly maxUnverifiedNudges?: number
  readonly requireSpecAudit?: boolean
  readonly verifyCitations?: boolean
  readonly budgetMs?: number
  readonly budgetWarnFraction?: number
  readonly stallRepeatThreshold?: number
  readonly detectOscillation?: boolean
  readonly readDriftThreshold?: number
}

interface SpecCriticOptions {
  readonly provider: ChatProvider
  readonly thinkingEffort?: ThinkingSelection
  readonly preferDiff?: boolean
  readonly budgetMs?: number
  readonly maxSteps?: number
  readonly minRemainingBudgetFraction?: number
  readonly minRemainingSteps?: number
  readonly maxPriorVerifyPasses?: number
  readonly maxCodeChars?: number
  readonly criticTimeoutMs?: number
  readonly telemetry?: TelemetryContext
}

interface ReasoningSandwichOptions {
  readonly planningEffort?: ThinkingSelection
  readonly implementationEffort?: ThinkingSelection
  readonly verificationEffort?: ThinkingSelection
  readonly planningSteps?: number
  /**
   * Optional provider inspected for budget-mode cache safety: when
   * `provider.isAdaptiveThinking?.() === false`, mid-turn effort mutations are skipped
   * unless `allowBudgetMode` is explicitly enabled.
   */
  readonly provider?: Pick<ChatProvider, 'isAdaptiveThinking'>
  /** Allow per-step effort switching even on non-adaptive budget-mode providers. */
  readonly allowBudgetMode?: boolean
  /** Effort level to escalate to after repeated verification failures (default: `'medium'`). */
  readonly escalationEffort?: ThinkingSelection
  /**
   * Consecutive verification failures before escalating from `implementationEffort` to
   * `escalationEffort` (`false` or `0` disables escalation; default: `2`).
   */
  readonly escalateAfterVerifyFailures?: number | false
}

interface FrontierHarnessExtensionOptions {
  readonly localContext?: LocalContextSnapshotOptions | false
  readonly editFeedback?: EditFeedbackAndBreakerOptions | false
  readonly verificationGate?: VerificationGateOptions | false
  readonly specCritic?: SpecCriticOptions | false
  readonly reasoningSandwich?: ReasoningSandwichOptions | false
}

function resolveSessionKey(sessionId?: string): string {
  return sessionId && sessionId.length > 0 ? sessionId : DEFAULT_SESSION_KEY
}

function canonicalizeTrackedPath(cwd: string | null | undefined, filePath: string): string {
  const normalized = cwd
    ? resolve(cwd, filePath)
    : filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

function formatDisplayPath(cwd: string | null | undefined, filePath: string): string {
  if (!cwd) return filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  const rel = relative(cwd, resolve(cwd, filePath)).replaceAll('\\', '/')
  return rel && !rel.startsWith('..') ? rel : filePath.replaceAll('\\', '/')
}

function stripQuotedStrings(command: string): string {
  return command.replace(/'[^']*'/g, ' ').replace(/"(?:\\.|[^"\\])*"/g, ' ')
}

/**
 * Checks whether a shell command masks exit codes via unguarded pipes (`|` without pipefail),
 * `set +e` / `set +o errexit`, or explicit success swallowing (`|| true`, `; true`, `|| :`,
 * `; :`, `|| echo`, `; echo`, `; exit 0`, etc.).
 */
function hasMaskedExitCode(command: string): boolean {
  const stripped = stripQuotedStrings(command)
  if (/(?:^|[;&|(\s\n])set\s+(?:\+e|\+o\s+errexit)(?=$|[\s;&|)\n])/.test(stripped)) {
    return true
  }
  if (
    /(?:\|\||;|\n)\s*(?:true\b|:(?=$|[\s;&|)\n])|(?:echo|printf)\b|exit(?:\s+0)?(?=$|[\s;&|)\n]))/.test(
      stripped
    )
  ) {
    return true
  }
  const hasPipe = /(?:^|[^|])\|(?:[^|]|$)/.test(stripped)
  if (hasPipe && !/\bpipefail\b/.test(stripped)) return true
  return false
}

function splitShellSegments(command: string): string[] {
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
    if (ch === '|') {
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current) segments.push(current)
  return segments
}

/**
 * Checks whether a shell command runs an actual verification suite rather than a no-op
 * (`--version`, `-v`, `--help`, `-h`) or quoted text (`echo "pnpm test"`, `printf "node --test"`).
 */
function isVerificationSuiteCommand(command: string): boolean {
  const rawSegments = splitShellSegments(command)
  for (const rawSegment of rawSegments) {
    const trimmedRaw = rawSegment
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s]*)\s+)+/, '')
      .trim()
    const strippedSegment = stripQuotedStrings(rawSegment)
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)+/, '')
      .trim()
    if (!strippedSegment) continue
    if (NON_VERIFY_LEADING_CMD_RE.test(strippedSegment)) continue
    if (NOOP_VERIFY_FLAG_RE.test(strippedSegment)) continue
    if (VERIFY_SUITE_CMD_PATTERN.test(strippedSegment)) return true
    if (
      !NODE_INLINE_EVAL_FLAG_RE.test(strippedSegment) &&
      DIRECT_NODE_TEST_FILE_RE.test(trimmedRaw)
    ) {
      return true
    }
  }
  return false
}

function extractExportOutline(content: string, ext: string): string[] {
  const symbols: string[] = []
  const seenLabels = new Set<string>()
  const seenNames = new Set<string>()
  const add = (label: string, symbolName = label) => {
    if (
      symbols.length >= MAX_OUTLINE_SYMBOLS_PER_FILE ||
      seenLabels.has(label) ||
      seenNames.has(symbolName)
    ) {
      return
    }
    seenLabels.add(label)
    seenNames.add(symbolName)
    symbols.push(label)
  }

  if (ext === '.py') {
    for (const match of content.matchAll(
      /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
    )) {
      if (!match[1].startsWith('_')) add(match[1])
    }
    return symbols
  }

  if (ext === '.go') {
    for (const match of content.matchAll(/^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)/gm)) {
      add(match[1])
    }
    return symbols
  }

  if (ext === '.rs') {
    for (const match of content.matchAll(
      /^pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
    )) {
      add(match[1])
    }
    return symbols
  }

  for (const match of content.matchAll(
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^>\n]{0,40}>)?\s*\((?:([^)\n]{0,40})\))?/gm
  )) {
    const params = match[2] !== undefined ? match[2].trim() : '…'
    add(`fn ${match[1]}(${params})`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`class ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?(const|let|var)\s+(?!enum\b)([A-Za-z_$][A-Za-z0-9_$]*)\b/gm
  )) {
    add(`${match[1]} ${match[2]}`, match[2])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`enum ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`interface ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:[=<])/gm
  )) {
    add(`type ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+declare\s+namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`namespace ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(/^[ \t]*export\s+(type\s+)?\{([\s\S]*?)\}/gm)) {
    const isBlockType = Boolean(match[1])
    const cleaned = match[2].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const rawEntry of cleaned.split(',')) {
      let spec = rawEntry.trim()
      if (!spec) continue
      const isTypeSpec = isBlockType || /^type\s+/.test(spec)
      spec = spec.replace(/^type\s+/, '').trim()
      if (!spec) continue
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(spec)
      let name: string | null = null
      if (asMatch) {
        const orig = asMatch[1]
        const alias = asMatch[2]
        name = alias === 'default' ? orig : alias
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(spec)) {
        name = spec
      }
      if (!name) continue
      add(isTypeSpec ? `type ${name}` : name, name)
    }
  }
  for (const match of content.matchAll(
    /^[ \t]*export\s+\*(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s+from\s+['"]([^'"\n]+)['"]/gm
  )) {
    if (match[1]) {
      add(`* as ${match[1]}`, match[1])
    } else {
      add(`* from '${match[2]}'`)
    }
  }
  for (const match of content.matchAll(/^[ \t]*module\.exports\s*=\s*\{([\s\S]*?)\}/gm)) {
    const cleaned = match[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const rawEntry of cleaned.split(',')) {
      const trimmed = rawEntry.trim()
      if (!trimmed) continue
      const keyMatch = /^(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*[:(]|$)/.exec(trimmed)
      if (keyMatch) add(keyMatch[1])
    }
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`fn ${match[1]}()`, match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`class ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:;|$)/gm
  )) {
    add(match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm
  )) {
    add(match[1])
  }
  return symbols
}

type WorkspaceTreeEntry = {
  baseLabel: string
  symbols: readonly string[]
}

async function describeWorkspaceFile(
  fullPath: string,
  relPath: string,
  includeSymbolOutlines: boolean
): Promise<WorkspaceTreeEntry> {
  let info
  try {
    info = await stat(fullPath)
  } catch {
    return { baseLabel: relPath, symbols: [] }
  }
  const ext = extname(relPath).toLowerCase()
  if (includeSymbolOutlines && OUTLINE_EXTENSIONS.has(ext) && info.size <= MAX_OUTLINE_FILE_BYTES) {
    try {
      const content = await readFile(fullPath, 'utf8')
      const lineCount = content.length === 0 ? 0 : content.split('\n').length
      const symbols = extractExportOutline(content, ext)
      return { baseLabel: `${relPath} (${lineCount}L)`, symbols }
    } catch {
      return { baseLabel: `${relPath} (${info.size}B)`, symbols: [] }
    }
  }
  return { baseLabel: `${relPath} (${info.size}B)`, symbols: [] }
}

/** Breadth-first workspace scan so large docs/assets folders never starve `src/` or `test/`. */
async function collectTreeEntriesBfs(
  rootDir: string,
  maxDepth: number,
  maxEntries: number,
  includeSymbolOutlines: boolean
): Promise<WorkspaceTreeEntry[]> {
  const treeEntries: WorkspaceTreeEntry[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 1 }]

  while (queue.length > 0 && treeEntries.length < maxEntries) {
    const current = queue.shift()
    if (!current || current.depth > maxDepth) continue
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))

    for (const entry of entries) {
      if (treeEntries.length >= maxEntries) break
      if (IGNORED_SNAPSHOT_DIRS.has(entry.name)) continue
      const fullPath = join(current.dir, entry.name)
      const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        treeEntries.push({ baseLabel: `${relPath}/`, symbols: [] })
        if (current.depth < maxDepth) {
          queue.push({ dir: fullPath, depth: current.depth + 1 })
        }
      } else if (entry.isFile()) {
        treeEntries.push(await describeWorkspaceFile(fullPath, relPath, includeSymbolOutlines))
      }
    }
  }
  return treeEntries
}

function formatOutlineSuffix(symbols: readonly string[], maxSuffixChars: number): string {
  if (symbols.length === 0 || maxSuffixChars <= 0) return ''
  const fullSuffix = `: ${symbols.join(', ')}`
  if (fullSuffix.length <= maxSuffixChars) return fullSuffix

  const included: string[] = []
  let currentLength = 0
  for (let i = 0; i < symbols.length - 1; i += 1) {
    const separator = included.length === 0 ? ': ' : ', '
    const nextLength = currentLength + separator.length + symbols[i].length
    if (nextLength + OUTLINE_TRUNCATION_SUFFIX.length > maxSuffixChars) break
    included.push(symbols[i])
    currentLength = nextLength
  }
  if (included.length === 0) return ''
  return `: ${included.join(', ')}${OUTLINE_TRUNCATION_SUFFIX}`
}

/**
 * Water-filling fair character allocation across file symbol outlines: short outlines keep
 * their full symbol list and donate surplus to remaining files, while verbose files truncate
 * cleanly at whole-symbol boundaries so no single file starves others out of the snapshot.
 */
function allocateOutlineSuffixes(
  entries: readonly WorkspaceTreeEntry[],
  outlineBudget: number
): string[] {
  const suffixes = entries.map(() => '')
  if (outlineBudget <= 0) return suffixes

  const candidates = entries
    .map((entry, index) => {
      if (entry.symbols.length === 0) return null
      const fullSuffix = `: ${entry.symbols.join(', ')}`
      return { index, symbols: entry.symbols, fullSuffix, fullLength: fullSuffix.length }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((left, right) => left.fullLength - right.fullLength || left.index - right.index)

  let remainingBudget = outlineBudget
  let remainingCount = candidates.length
  for (const candidate of candidates) {
    const fairShare = Math.floor(remainingBudget / remainingCount)
    const chosen =
      candidate.fullLength <= fairShare
        ? candidate.fullSuffix
        : formatOutlineSuffix(candidate.symbols, fairShare)
    suffixes[candidate.index] = chosen
    remainingBudget -= chosen.length
    remainingCount -= 1
  }

  return suffixes
}

async function readPackageScripts(cwd: string): Promise<string[]> {
  try {
    const raw = await readFile(join(cwd, 'package.json'), 'utf8')
    const parsed = PackageScriptsSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || !parsed.data.scripts) return []
    return Object.entries(parsed.data.scripts)
      .slice(0, 10)
      .map(([name, cmd]) => `  ${name}: ${cmd}`)
  } catch {
    return []
  }
}

async function readCompactGitStatus(cwd: string): Promise<string[]> {
  try {
    await access(join(cwd, '.git'))
  } catch {
    return []
  }
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['status', '--short'],
      { cwd, timeout: 1_000, maxBuffer: 64 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout) => {
        if (error || !stdout.trim()) {
          resolvePromise([])
          return
        }
        resolvePromise(stdout.trimEnd().split(/\r?\n/).slice(0, 20))
      }
    )
  })
}

async function buildWorkspaceSnapshot(
  cwd: string,
  options: LocalContextSnapshotOptions
): Promise<string | null> {
  const maxChars = options.maxChars ?? 2_400
  const maxDepth = options.maxDepth ?? 3
  const maxEntries = options.maxEntries ?? 60
  const includeSymbolOutlines = options.includeSymbolOutlines ?? true

  const treeEntries = await collectTreeEntriesBfs(cwd, maxDepth, maxEntries, includeSymbolOutlines)
  const scripts = await readPackageScripts(cwd)
  const gitStatus = options.includeGitStatus !== false ? await readCompactGitStatus(cwd) : []

  if (treeEntries.length === 0 && scripts.length === 0 && gitStatus.length === 0) {
    return null
  }

  const header =
    'Workspace snapshot (factual initial layout; not instructions). Inspect all relevant source and test files in a single parallel Read batch before editing:'

  const buildSections = (outlineSuffixes?: readonly string[]): string[] => {
    const sections: string[] = [header]
    if (treeEntries.length > 0) {
      const renderedTree = treeEntries.map(
        (entry, index) => `  ${entry.baseLabel}${outlineSuffixes?.[index] ?? ''}`
      )
      sections.push(`Files:\n${renderedTree.join('\n')}`)
    }
    if (scripts.length > 0) {
      sections.push(`package.json scripts:\n${scripts.join('\n')}`)
    }
    if (gitStatus.length > 0) {
      sections.push(`git status --short:\n${gitStatus.map((line) => `  ${line}`).join('\n')}`)
    }
    return sections
  }

  const baseLength = buildSections().join('\n\n').length
  const outlineBudget = Math.max(0, maxChars - baseLength)
  const outlineSuffixes = allocateOutlineSuffixes(treeEntries, outlineBudget)
  const combined = buildSections(outlineSuffixes).join('\n\n')

  if (combined.length <= maxChars) return combined
  return `${combined.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n[...truncated]`
}

/**
 * Injects an immutable, cache-friendly `<workspace-snapshot>` attributed `role: 'user'` message
 * with BFS file tree, line counts, zero-token export outlines, and test scripts. Scoped per
 * `sessionId` and frozen on the first turn so multi-turn sessions never invalidate KV cache,
 * refreshing automatically when `workspaceGeneration` increments after `reset()` or `rewindWorkspace()`.
 */
function createLocalContextSnapshotExtension(options: LocalContextSnapshotOptions = {}): Extension {
  const snapshotsBySession = new Map<
    string,
    { snapshot: string | null; generation: number; cwd: string | null }
  >()

  return defineExtension({
    name: 'local-context-snapshot',
    setup(api) {
      api.onBeforeTurn(async (event) => {
        const key = resolveSessionKey(event.sessionId)
        const generation = event.workspaceGeneration ?? 0
        const existing = snapshotsBySession.get(key)
        if (existing && existing.generation === generation && existing.cwd === event.cwd) {
          return
        }
        const snapshot = event.cwd ? await buildWorkspaceSnapshot(event.cwd, options) : null
        if (!existing && snapshotsBySession.size >= MAX_SNAPSHOT_SESSIONS) {
          const oldest = snapshotsBySession.keys().next().value
          if (oldest !== undefined) snapshotsBySession.delete(oldest)
        }
        snapshotsBySession.set(key, { snapshot, generation, cwd: event.cwd })
      })

      api.onBeforeModelStep((event) => {
        const cached = snapshotsBySession.get(resolveSessionKey(event.sessionId))
        if (!cached?.snapshot) return
        return {
          messages: [
            { role: 'user', parts: [{ type: 'text', text: cached.snapshot }] },
            ...event.messages
          ]
        }
      })
    }
  })
}

/**
 * Surfaces Edit's windowed diff and fuzzy-match indicator directly in tool output and enforces
 * a per-session, canonical-path 2-strike edit circuit breaker to stop blind edit-mismatch loops
 * without penalizing denied/validation errors.
 */
function createEditFeedbackAndBreakerExtension(
  options: EditFeedbackAndBreakerOptions = {}
): Extension {
  const includeWindowedDiff = options.includeWindowedDiff ?? true
  const maxDiffChars = options.maxDiffChars ?? 1_800
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 2
  const failuresBySession = new Map<string, Map<string, number>>()

  const getFailureMap = (sessionId?: string): Map<string, number> => {
    const key = resolveSessionKey(sessionId)
    let map = failuresBySession.get(key)
    if (!map) {
      map = new Map<string, number>()
      failuresBySession.set(key, map)
    }
    return map
  }

  return defineExtension({
    name: 'edit-feedback-and-breaker',
    setup(api) {
      api.onBeforeTurn((event) => {
        failuresBySession.set(resolveSessionKey(event.sessionId), new Map())
      })

      api.onAfterTurn((event) => {
        failuresBySession.delete(resolveSessionKey(event.sessionId))
      })

      api.onToolCall((event) => {
        if (event.toolName !== 'Edit') return { action: 'allow' }
        const parsed = FilePathInputSchema.safeParse(event.input)
        if (!parsed.success) return { action: 'allow' }
        const key = canonicalizeTrackedPath(event.cwd, parsed.data.file_path)
        const failures = getFailureMap(event.sessionId).get(key) ?? 0
        if (failures >= maxConsecutiveFailures) {
          return {
            action: 'block',
            reason: `Edit circuit breaker: "${parsed.data.file_path}" failed ${failures} consecutive edits. Call Read on "${parsed.data.file_path}" to inspect exact current lines before retrying Edit, or use Write for a clean file update.`
          }
        }
        return { action: 'allow' }
      })

      api.onToolResult((event) => {
        const parsedInput = FilePathInputSchema.safeParse(event.input)
        const pathKey = parsedInput.success
          ? canonicalizeTrackedPath(event.cwd, parsedInput.data.file_path)
          : null
        const failureMap = getFailureMap(event.sessionId)

        if (event.toolName === 'Read' || event.toolName === 'Write') {
          if (!event.isError && pathKey) {
            failureMap.delete(pathKey)
          }
          return
        }

        if (event.toolName !== 'Edit') return

        if (event.isError) {
          const isContentFailure =
            event.errorKind !== 'blocked' &&
            event.errorKind !== 'denied' &&
            event.errorKind !== 'validation'
          if (pathKey && isContentFailure) {
            failureMap.set(pathKey, (failureMap.get(pathKey) ?? 0) + 1)
          }
          return
        }

        if (pathKey) failureMap.delete(pathKey)
        if (!includeWindowedDiff || event.details === undefined) return

        const details = EditResultDetailsSchema.safeParse(event.details)
        if (!details.success || !details.data.diff) return

        const modeNote =
          details.data.matchMode === 'fuzzy'
            ? ' (matched via fuzzy whitespace/punctuation normalization)'
            : ''
        const diffBody =
          details.data.diff.length > maxDiffChars
            ? `${details.data.diff.slice(0, maxDiffChars)}\n[diff truncated]`
            : details.data.diff
        return {
          output: `${event.output}${modeNote}\n\n${diffBody}`
        }
      })
    }
  })
}

type VerifyTurnState = {
  cwd: string | null
  modifiedFilePaths: Map<string, string>
  dirtySinceLastVerify: boolean
  unverifiedNudges: number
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
    modifiedFilePaths: new Map<string, string>(),
    dirtySinceLastVerify: false,
    unverifiedNudges: 0,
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

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ')
}

function countActualFileLines(content: string): number {
  if (content.length === 0) return 0
  const lines = content.split('\n')
  return content.endsWith('\n') ? lines.length - 1 : lines.length
}

async function findBrokenFileLineCitations(assistantText: string, cwd: string): Promise<string[]> {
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
      if (info.size <= MAX_OSCILLATION_FILE_BYTES) {
        const content = await readFile(fullPath, 'utf8')
        const lineCount = countActualFileLines(content)
        const maxLine = endLine !== undefined ? Math.max(startLine, endLine) : startLine
        if (maxLine > lineCount) {
          broken.push(`${citation} (file has ${lineCount} lines)`)
        }
      }
    } catch {
      broken.push(`${citation} (file does not exist)`)
    }
  }
  return broken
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
 * Enforces SemaPLC's edit-voids-verdicts invariant per session, rejects exit-code-masking
 * piped commands, detects identical verification failure stalls, cross-file working-tree
 * oscillation cycles, and low-novelty read-only exploration drift, and emits a single
 * tail-appended time-budget wrap-up notice when `budgetMs` nears exhaustion.
 */
function createVerificationGateExtension(options: VerificationGateOptions = {}): Extension {
  const maxUnverifiedNudges = options.maxUnverifiedNudges ?? 2
  // Opt-in only: empirical live A/B evals (and arXiv:2608.11888) showed unconditional
  // post-pass L2 audit turns add +24s latency and cause deadline regressions on solved tasks.
  const requireSpecAudit = options.requireSpecAudit ?? false
  const verifyCitations = options.verifyCitations ?? false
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
          const brokenCitations = await findBrokenFileLineCitations(assistantText, effectiveCwd)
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

type CriticTurnState = {
  promptText: string
  cwd: string | null
  startedAtMs: number
  stepCount: number
  baselineContents: Map<string, string | null>
  modifiedFiles: Map<string, string>
  dirtySinceLastVerify: boolean
  verifyPassCount: number
  lastVerifyCommand: string | null
  criticRan: boolean
}

function parseSpecCriticOutput(text: string): z.infer<typeof SpecCriticResponseSchema> | null {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace <= firstBrace) return null
  try {
    const parsed = SpecCriticResponseSchema.safeParse(
      JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    )
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function readModifiedFilesForCritic(
  modifiedFiles: ReadonlyMap<string, string>,
  baselineContents: ReadonlyMap<string, string | null>,
  maxCodeChars: number,
  preferDiff: boolean
): Promise<string> {
  const entries = [...modifiedFiles.entries()].sort((left, right) =>
    left[0].localeCompare(right[0])
  )
  const blocks: string[] = []
  let used = 0

  for (const [displayPath, fullPath] of entries) {
    let content: string
    try {
      content = await readFile(fullPath, 'utf8')
    } catch {
      continue
    }
    let header = `=== ${displayPath} ===\n`
    let renderedContent = content
    if (preferDiff && baselineContents.has(displayPath)) {
      const baseline = baselineContents.get(displayPath)
      if (baseline !== undefined && baseline !== null) {
        const windowed = generateWindowedDiff(
          baseline.replaceAll('\r\n', '\n'),
          content.replaceAll('\r\n', '\n'),
          5
        )
        if (!windowed.diff) continue
        if (windowed.diff.length < content.length * 0.85) {
          header = `=== ${displayPath} (unified diff, +${windowed.addedLines}/-${windowed.removedLines}) ===\n`
          renderedContent = windowed.diff
        }
      } else if (baseline === null) {
        header = `=== ${displayPath} (new file) ===\n`
      }
    }
    const remaining = maxCodeChars - used - header.length - 4
    if (remaining <= 64) break
    const body =
      renderedContent.length <= remaining
        ? renderedContent
        : `${renderedContent.slice(0, remaining - 16)}\n[...truncated]`
    const block = `${header}${body}`
    blocks.push(block)
    used += block.length + 2
  }
  return blocks.join('\n\n')
}

const SPEC_CRITIC_SYSTEM_PROMPT = [
  'You are an independent, strictly factual code specification auditor. Be concise and output JSON immediately.',
  'Compare the modified source diffs/files against EVERY numbered requirement and edge case stated in the user task.',
  'Specifically trace concrete code bugs visible in the implementation: floating-point precision drift across repeated fractional increments, exact boundary inequalities (<= vs <), empty-input edge cases, line-ending and EOF newline preservation, missing error throws or wrong error classes, escaping/quoting bugs, cycle or missing-reference detection, prototype key hazards, and deterministic ordering.',
  'Do NOT report style preferences, comments, or speculative concerns not grounded in the task specification.',
  'Respond with ONLY valid JSON matching:',
  '{"verdict":"PASS","gaps":[]}',
  'or:',
  '{"verdict":"GAP","gaps":[{"requirement":"short req ref","file":"path","defect":"exact code defect and minimal fix"}]}'
].join('\n')

/**
 * Budget-gated, single-shot, tool-free L3 Diff-First Critic (`arXiv:2610.34577`).
 * Captures pre-edit baseline snapshots on `onToolCall` so large files audit via compact
 * windowed unified diffs rather than 14,000 chars of untouched boilerplate. Runs in an
 * isolated prompt with zero assistant chain-of-thought (eliminating confirmation bias),
 * records its own telemetry span/usage transparently, and fails open on error/timeout.
 */
function createSpecCriticExtension(options: SpecCriticOptions): Extension {
  const minRemainingBudgetFraction = options.minRemainingBudgetFraction ?? 0.45
  const minRemainingSteps = options.minRemainingSteps ?? 3
  const maxPriorVerifyPasses = options.maxPriorVerifyPasses ?? 1
  const maxCodeChars = options.maxCodeChars ?? 14_000
  const criticTimeoutMs = options.criticTimeoutMs ?? 25_000
  const thinkingEffort = options.thinkingEffort ?? 'low'
  const preferDiff = options.preferDiff ?? true
  const stateBySession = new Map<string, CriticTurnState>()

  return defineExtension({
    name: 'l3-spec-critic',
    setup(api) {
      api.onBeforeTurn((event) => {
        stateBySession.set(resolveSessionKey(event.sessionId), {
          promptText: event.promptText,
          cwd: event.cwd,
          startedAtMs: performance.now(),
          stepCount: 0,
          baselineContents: new Map<string, string | null>(),
          modifiedFiles: new Map<string, string>(),
          dirtySinceLastVerify: false,
          verifyPassCount: 0,
          lastVerifyCommand: null,
          criticRan: false
        })
      })

      api.onBeforeModelStep((event) => {
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (state) state.stepCount = event.step
      })

      api.onAfterTurn((event) => {
        stateBySession.delete(resolveSessionKey(event.sessionId))
      })

      api.onToolCall(async (event) => {
        if (event.toolName !== 'Edit' && event.toolName !== 'Write') return { action: 'allow' }
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state) return { action: 'allow' }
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
        if (!state.baselineContents.has(displayPath)) {
          try {
            state.baselineContents.set(displayPath, await readFile(resolvedTarget.path, 'utf8'))
          } catch {
            state.baselineContents.set(displayPath, null)
          }
        }
        return { action: 'allow' }
      })

      api.onToolResult((event) => {
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state || event.isError) return
        if (event.toolName === 'Edit' || event.toolName === 'Write') {
          const parsed = FilePathInputSchema.safeParse(event.input)
          if (parsed.success) {
            const fullPath = resolve(event.cwd, parsed.data.file_path)
            const displayPath = formatDisplayPath(event.cwd, parsed.data.file_path)
            state.modifiedFiles.set(displayPath, fullPath)
          }
          state.dirtySinceLastVerify = true
        } else if (event.toolName === 'Bash') {
          const parsed = BashCommandInputSchema.safeParse(event.input)
          if (
            parsed.success &&
            isVerificationSuiteCommand(parsed.data.command) &&
            !hasMaskedExitCode(parsed.data.command)
          ) {
            state.dirtySinceLastVerify = false
            state.verifyPassCount += 1
            state.lastVerifyCommand = parsed.data.command
          }
        }
      })

      api.onAfterModelStep(async (event) => {
        if (event.step.toolResults.length > 0) return
        if (event.signal?.aborted) return
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state || state.criticRan || state.modifiedFiles.size === 0) return
        if (state.dirtySinceLastVerify || !state.promptText.trim()) return
        // Skip critic when the agent already ran multiple passing verification iterations.
        if (state.verifyPassCount > maxPriorVerifyPasses) return

        const remainingSteps =
          options.maxSteps !== undefined
            ? options.maxSteps - Math.max(1, state.stepCount)
            : event.remainingSteps
        if (remainingSteps !== undefined && remainingSteps < minRemainingSteps) {
          return
        }

        let effectiveTimeoutMs = criticTimeoutMs
        if (options.budgetMs !== undefined && options.budgetMs > 0) {
          const elapsed = event.elapsedMs ?? performance.now() - state.startedAtMs
          const remaining = options.budgetMs - elapsed
          if (remaining < options.budgetMs * minRemainingBudgetFraction) {
            return
          }
          effectiveTimeoutMs = Math.min(
            criticTimeoutMs,
            Math.max(4_000, Math.floor(remaining * 0.4))
          )
        }

        state.criticRan = true
        const codeBundle = await readModifiedFilesForCritic(
          state.modifiedFiles,
          state.baselineContents,
          maxCodeChars,
          preferDiff
        )
        if (!codeBundle || event.signal?.aborted) return

        const criticController = new AbortController()
        const onParentAbort = (): void => {
          criticController.abort(event.signal?.reason)
        }
        if (event.signal) {
          if (event.signal.aborted) {
            criticController.abort(event.signal.reason)
          } else {
            event.signal.addEventListener('abort', onParentAbort, { once: true })
          }
        }
        const timer = setTimeout(() => criticController.abort(), effectiveTimeoutMs)
        const spanId = `critic-${randomUUID().slice(0, 8)}`
        const spanStartMs = performance.now()
        const spanStart: TelemetrySpanStart | null = options.telemetry
          ? {
              traceId: options.telemetry.traceId,
              spanId,
              kind: 'model_step',
              name: 'spec-critic',
              startedAtMs: spanStartMs
            }
          : null
        if (spanStart && options.telemetry?.parentSpanId) {
          spanStart.parentSpanId = options.telemetry.parentSpanId
        }
        if (spanStart) options.telemetry?.sink.onSpanStart?.(spanStart)

        try {
          const stream = await options.provider.stream({
            messages: [
              { role: 'system', parts: [{ type: 'text', text: SPEC_CRITIC_SYSTEM_PROMPT }] },
              {
                role: 'user',
                parts: [
                  {
                    type: 'text',
                    text: [
                      'Task Specification:',
                      state.promptText,
                      '',
                      `Last Passing Test Command: ${state.lastVerifyCommand ?? '(verified)'}`,
                      '',
                      'Current Modified Source Files:',
                      codeBundle
                    ].join('\n')
                  }
                ]
              }
            ],
            thinkingEffort,
            // Reserve headroom for adaptive thinking tokens plus the compact JSON verdict.
            maxTokens: 2_400,
            cacheRetention: 'none',
            collectPerformanceMetrics: true,
            signal: criticController.signal
          })
          let responseText = ''
          let usage: ProviderUsage | undefined
          let finishReason: TelemetrySpanEnd['finishReason']
          let ttftMs: number | undefined
          for await (const part of stream) {
            if (part.type === 'text-delta') {
              if (ttftMs === undefined)
                ttftMs = Math.max(0, Math.round(performance.now() - spanStartMs))
              responseText += part.delta
            } else if (isProviderFinish(part)) {
              if (part.usage) usage = part.usage
              if (part.reason === 'stop' || part.reason === 'length') {
                finishReason = part.reason
              }
            }
          }
          if (options.telemetry) {
            const finishedAtMs = performance.now()
            const spanEnd: TelemetrySpanEnd = {
              traceId: options.telemetry.traceId,
              spanId,
              kind: 'model_step',
              name: 'spec-critic',
              startedAtMs: spanStartMs,
              finishedAtMs,
              durationMs: Math.max(0, Math.round(finishedAtMs - spanStartMs)),
              status: 'ok'
            }
            if (options.telemetry.parentSpanId)
              spanEnd.parentSpanId = options.telemetry.parentSpanId
            if (usage) spanEnd.usage = usage
            if (finishReason) spanEnd.finishReason = finishReason
            if (ttftMs !== undefined) spanEnd.timeToFirstTokenMs = ttftMs
            options.telemetry.sink.onSpanEnd?.(spanEnd)
          }

          const parsed = parseSpecCriticOutput(responseText)
          if (!parsed || parsed.verdict !== 'GAP' || parsed.gaps.length === 0) {
            return undefined
          }

          const gapLines = parsed.gaps
            .slice(0, 4)
            .map((gap, idx) => `${idx + 1}. [${gap.file}] ${gap.requirement}: ${gap.defect}`)
            .join('\n')
          return {
            action: 'continue',
            continuationPrompt: `Independent specification audit found concrete defect(s) in your modified files:\n${gapLines}\n\nFix these exact defect(s) directly, then re-run the test suite once to confirm it passes.`
          }
        } catch {
          if (options.telemetry) {
            const finishedAtMs = performance.now()
            const spanEnd: TelemetrySpanEnd = {
              traceId: options.telemetry.traceId,
              spanId,
              kind: 'model_step',
              name: 'spec-critic',
              startedAtMs: spanStartMs,
              finishedAtMs,
              durationMs: Math.max(0, Math.round(finishedAtMs - spanStartMs)),
              status: criticController.signal.aborted ? 'aborted' : 'error'
            }
            if (options.telemetry.parentSpanId)
              spanEnd.parentSpanId = options.telemetry.parentSpanId
            options.telemetry.sink.onSpanEnd?.(spanEnd)
          }
          // Fail open: critic errors or timeouts never block a passing turn.
          return undefined
        } finally {
          clearTimeout(timer)
          event.signal?.removeEventListener('abort', onParentAbort)
        }
      })
    }
  })
}

/**
 * Allocates compute dynamically across model steps ("Reasoning Sandwich"):
 * high reasoning effort on initial planning step(s) and final post-verification synthesis,
 * low reasoning effort on routine intermediate tool-execution steps, while keeping
 * `tools` and `system` byte-identical so prompt caching stays 100% intact.
 *
 * Budget-mode safety: skips per-step effort overrides when `provider.isAdaptiveThinking?.() === false`
 * (or `event.adaptiveThinking === false`) unless `allowBudgetMode` is explicitly enabled, preventing
 * budget-token KV cache invalidations. Optionally escalates effort after consecutive verification failures.
 */
function createReasoningSandwichExtension(options: ReasoningSandwichOptions = {}): Extension {
  const planningEffort = options.planningEffort ?? 'high'
  const implementationEffort = options.implementationEffort ?? 'low'
  const verificationEffort = options.verificationEffort ?? 'high'
  const escalationEffort = options.escalationEffort ?? 'medium'
  const escalateAfterVerifyFailures =
    options.escalateAfterVerifyFailures === false
      ? 0
      : Math.max(0, options.escalateAfterVerifyFailures ?? 2)
  const planningSteps = Math.max(1, options.planningSteps ?? 1)
  const allowBudgetMode = options.allowBudgetMode ?? false
  const stateBySession = new Map<
    string,
    { hasEdits: boolean; verifiedClean: boolean; consecutiveVerifyFailures: number }
  >()

  return defineExtension({
    name: 'reasoning-sandwich',
    setup(api) {
      api.onBeforeTurn((event) => {
        stateBySession.set(resolveSessionKey(event.sessionId), {
          hasEdits: false,
          verifiedClean: false,
          consecutiveVerifyFailures: 0
        })
      })

      api.onAfterTurn((event) => {
        stateBySession.delete(resolveSessionKey(event.sessionId))
      })

      api.onToolResult((event) => {
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state) return
        if (!event.isError && (event.toolName === 'Edit' || event.toolName === 'Write')) {
          state.hasEdits = true
          state.verifiedClean = false
        } else if (event.toolName === 'Bash') {
          const parsed = BashCommandInputSchema.safeParse(event.input)
          if (
            parsed.success &&
            isVerificationSuiteCommand(parsed.data.command) &&
            !hasMaskedExitCode(parsed.data.command)
          ) {
            if (!event.isError) {
              state.verifiedClean = true
              state.consecutiveVerifyFailures = 0
            } else {
              state.verifiedClean = false
              state.consecutiveVerifyFailures += 1
            }
          }
        }
      })

      api.onBeforeModelStep((event) => {
        if (
          !allowBudgetMode &&
          (options.provider?.isAdaptiveThinking?.() === false || event.adaptiveThinking === false)
        ) {
          return undefined
        }
        if (event.step <= planningSteps) {
          return { thinkingEffort: planningEffort }
        }
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!event.toolsAllowed || (state?.hasEdits && state.verifiedClean)) {
          return { thinkingEffort: verificationEffort }
        }
        if (
          escalateAfterVerifyFailures > 0 &&
          state !== undefined &&
          state.consecutiveVerifyFailures >= escalateAfterVerifyFailures
        ) {
          return { thinkingEffort: escalationEffort }
        }
        return { thinkingEffort: implementationEffort }
      })
    }
  })
}

/** Composes Mico's empirically grounded frontier harness extensions as one opt-in bundle. */
function createFrontierHarnessExtensions(
  options: FrontierHarnessExtensionOptions = {}
): Extension[] {
  const extensions: Extension[] = []
  if (options.localContext !== false) {
    extensions.push(createLocalContextSnapshotExtension(options.localContext))
  }
  if (options.reasoningSandwich) {
    extensions.push(createReasoningSandwichExtension(options.reasoningSandwich))
  }
  if (options.editFeedback !== false) {
    extensions.push(createEditFeedbackAndBreakerExtension(options.editFeedback))
  }
  if (options.verificationGate !== false) {
    extensions.push(createVerificationGateExtension(options.verificationGate))
  }
  if (options.specCritic) {
    extensions.push(createSpecCriticExtension(options.specCritic))
  }
  return extensions
}

export {
  createEditFeedbackAndBreakerExtension,
  createFrontierHarnessExtensions,
  createLocalContextSnapshotExtension,
  createReasoningSandwichExtension,
  createSpecCriticExtension,
  createVerificationGateExtension,
  findBrokenFileLineCitations,
  hasMaskedExitCode,
  isVerificationSuiteCommand
}
export type {
  EditFeedbackAndBreakerOptions,
  FrontierHarnessExtensionOptions,
  LocalContextSnapshotOptions,
  ReasoningSandwichOptions,
  SpecCriticOptions,
  VerificationGateOptions
}
