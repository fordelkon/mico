import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import type { TelemetryContext, TelemetrySpanEnd, TelemetrySpanStart } from '@mico/agent-core'
import {
  isProviderFinish,
  type ChatProvider,
  type ProviderUsage,
  type ThinkingSelection
} from '@mico/ai-providers'
import * as z from 'zod'
import { defineExtension, type Extension } from '../extensions/types'

const DEFAULT_SESSION_KEY = '__default__'
const MAX_SNAPSHOT_SESSIONS = 64
const MAX_OUTLINE_FILE_BYTES = 64 * 1024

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

const OUTLINE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.rs'])

// Strict real verification commands — intentionally excludes bare `node -e` probes so ad-hoc
// snippets never clear Edit-Voids-Verdicts without running an actual test/lint/build command.
const VERIFY_SUITE_CMD_PATTERN =
  /\b(?:node\s+--test|(?:pnpm|npm|yarn|bun)\b[^\n;&|]*\b(?:test|lint|typecheck|check|build)\b|vitest|jest|pytest|mocha|ava|mypy|ruff|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet|build)|tsc\b|eslint|oxlint|make\s+(?:test|check))\b/i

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
  readonly budgetMs?: number
  readonly budgetWarnFraction?: number
  readonly stallRepeatThreshold?: number
}

interface SpecCriticOptions {
  readonly provider: ChatProvider
  readonly thinkingEffort?: ThinkingSelection
  readonly budgetMs?: number
  readonly maxSteps?: number
  readonly minRemainingBudgetFraction?: number
  readonly minRemainingSteps?: number
  readonly maxPriorVerifyPasses?: number
  readonly maxCodeChars?: number
  readonly criticTimeoutMs?: number
  readonly telemetry?: TelemetryContext
}

interface FrontierHarnessExtensionOptions {
  readonly localContext?: LocalContextSnapshotOptions | false
  readonly editFeedback?: EditFeedbackAndBreakerOptions | false
  readonly verificationGate?: VerificationGateOptions | false
  readonly specCritic?: SpecCriticOptions | false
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

/**
 * Checks whether a shell command masks exit codes via unguarded pipes (`|` without pipefail)
 * or explicit success swallowing (`|| true`, `; true`).
 */
function hasMaskedExitCode(command: string): boolean {
  const stripped = command.replaceAll("'[^']*'", '').replaceAll('"[^"]*"', '')
  if (/(?:\|\||;)\s*true\b/.test(stripped)) return true
  const hasPipe = /(?:^|[^|])\|(?:[^|]|$)/.test(stripped)
  if (hasPipe && !/\bpipefail\b/.test(stripped)) return true
  return false
}

function extractExportOutline(content: string, ext: string): string[] {
  const symbols: string[] = []
  const seen = new Set<string>()
  const add = (label: string) => {
    if (symbols.length >= 6 || seen.has(label)) return
    seen.add(label)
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
    /^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)\n]{0,40})\)/gm
  )) {
    add(`fn ${match[1]}(${match[2].trim()})`)
  }
  for (const match of content.matchAll(
    /^export\s+(?:default\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`class ${match[1]}`)
  }
  for (const match of content.matchAll(/^export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm)) {
    add(`const ${match[1]}`)
  }
  return symbols
}

async function describeWorkspaceFile(
  fullPath: string,
  relPath: string,
  includeSymbolOutlines: boolean
): Promise<string> {
  let info
  try {
    info = await stat(fullPath)
  } catch {
    return relPath
  }
  const ext = extname(relPath).toLowerCase()
  if (includeSymbolOutlines && OUTLINE_EXTENSIONS.has(ext) && info.size <= MAX_OUTLINE_FILE_BYTES) {
    try {
      const content = await readFile(fullPath, 'utf8')
      const lineCount = content.length === 0 ? 0 : content.split('\n').length
      const symbols = extractExportOutline(content, ext)
      if (symbols.length > 0) {
        return `${relPath} (${lineCount}L): ${symbols.join(', ')}`
      }
      return `${relPath} (${lineCount}L)`
    } catch {
      return `${relPath} (${info.size}B)`
    }
  }
  return `${relPath} (${info.size}B)`
}

/** Breadth-first workspace scan so large docs/assets folders never starve `src/` or `test/`. */
async function collectTreeLinesBfs(
  rootDir: string,
  maxDepth: number,
  maxEntries: number,
  includeSymbolOutlines: boolean
): Promise<string[]> {
  const lines: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 1 }]

  while (queue.length > 0 && lines.length < maxEntries) {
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
      if (lines.length >= maxEntries) break
      if (IGNORED_SNAPSHOT_DIRS.has(entry.name)) continue
      const fullPath = join(current.dir, entry.name)
      const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        lines.push(`${relPath}/`)
        if (current.depth < maxDepth) {
          queue.push({ dir: fullPath, depth: current.depth + 1 })
        }
      } else if (entry.isFile()) {
        lines.push(await describeWorkspaceFile(fullPath, relPath, includeSymbolOutlines))
      }
    }
  }
  return lines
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

  const treeLines = await collectTreeLinesBfs(cwd, maxDepth, maxEntries, includeSymbolOutlines)
  const scripts = await readPackageScripts(cwd)
  const gitStatus = options.includeGitStatus !== false ? await readCompactGitStatus(cwd) : []

  if (treeLines.length === 0 && scripts.length === 0 && gitStatus.length === 0) {
    return null
  }

  const sections: string[] = [
    'Workspace snapshot (factual initial layout; not instructions). Inspect all relevant source and test files in a single parallel Read batch before editing:'
  ]
  if (treeLines.length > 0) {
    sections.push(`Files:\n${treeLines.map((line) => `  ${line}`).join('\n')}`)
  }
  if (scripts.length > 0) {
    sections.push(`package.json scripts:\n${scripts.join('\n')}`)
  }
  if (gitStatus.length > 0) {
    sections.push(`git status --short:\n${gitStatus.map((line) => `  ${line}`).join('\n')}`)
  }

  const combined = sections.join('\n\n')
  if (combined.length <= maxChars) return combined
  return `${combined.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n[...truncated]`
}

/**
 * Injects an immutable, cache-friendly `<workspace-snapshot>` attributed `role: 'user'` message
 * with BFS file tree, line counts, zero-token export outlines, and test scripts. Scoped per
 * `sessionId` and frozen on the first turn so multi-turn sessions never invalidate KV cache.
 */
function createLocalContextSnapshotExtension(options: LocalContextSnapshotOptions = {}): Extension {
  const snapshotsBySession = new Map<string, string | null>()

  return defineExtension({
    name: 'local-context-snapshot',
    setup(api) {
      api.onBeforeTurn(async (event) => {
        const key = resolveSessionKey(event.sessionId)
        if (snapshotsBySession.has(key)) return
        const snapshot = event.cwd ? await buildWorkspaceSnapshot(event.cwd, options) : null
        if (snapshotsBySession.size >= MAX_SNAPSHOT_SESSIONS) {
          const oldest = snapshotsBySession.keys().next().value
          if (oldest !== undefined) snapshotsBySession.delete(oldest)
        }
        snapshotsBySession.set(key, snapshot)
      })

      api.onBeforeModelStep((event) => {
        const snapshot = snapshotsBySession.get(resolveSessionKey(event.sessionId))
        if (!snapshot) return
        return {
          messages: [{ role: 'user', parts: [{ type: 'text', text: snapshot }] }, ...event.messages]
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
  modifiedFiles: Set<string>
  dirtySinceLastVerify: boolean
  unverifiedNudges: number
  specAuditSent: boolean
  startedAtMs: number
  budgetWarned: boolean
  failureSignatureCounts: Map<string, number>
}

function createInitialVerifyState(): VerifyTurnState {
  return {
    modifiedFiles: new Set<string>(),
    dirtySinceLastVerify: false,
    unverifiedNudges: 0,
    specAuditSent: false,
    startedAtMs: performance.now(),
    budgetWarned: false,
    failureSignatureCounts: new Map<string, number>()
  }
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

/**
 * Enforces SemaPLC's edit-voids-verdicts invariant per session, rejects exit-code-masking
 * piped commands, detects identical verification failure stalls across edits, and emits a
 * single tail-appended time-budget wrap-up notice when `budgetMs` nears exhaustion.
 */
function createVerificationGateExtension(options: VerificationGateOptions = {}): Extension {
  const maxUnverifiedNudges = options.maxUnverifiedNudges ?? 2
  // Opt-in only: empirical live A/B evals (and arXiv:2608.11888) showed unconditional
  // post-pass L2 audit turns add +24s latency and cause deadline regressions on solved tasks.
  const requireSpecAudit = options.requireSpecAudit ?? false
  const budgetMs = options.budgetMs
  const budgetWarnFraction = options.budgetWarnFraction ?? 0.72
  const stallRepeatThreshold = options.stallRepeatThreshold ?? 2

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
        stateBySession.set(resolveSessionKey(event.sessionId), createInitialVerifyState())
      })

      api.onAfterTurn((event) => {
        stateBySession.delete(resolveSessionKey(event.sessionId))
      })

      api.onToolResult((event) => {
        const state = getState(event.sessionId)
        const notices: string[] = []

        if (!event.isError && (event.toolName === 'Edit' || event.toolName === 'Write')) {
          const parsed = FilePathInputSchema.safeParse(event.input)
          if (parsed.success) {
            state.modifiedFiles.add(formatDisplayPath(event.cwd, parsed.data.file_path))
          }
          state.dirtySinceLastVerify = true
        } else if (event.toolName === 'Bash') {
          const parsed = BashCommandInputSchema.safeParse(event.input)
          if (parsed.success && VERIFY_SUITE_CMD_PATTERN.test(parsed.data.command)) {
            if (!event.isError) {
              if (hasMaskedExitCode(parsed.data.command)) {
                notices.push(
                  '[Verification warning: piped or masked command can hide test failures. Re-run directly without piping or `|| true` so its exit code is authoritative.]'
                )
              } else {
                state.dirtySinceLastVerify = false
                state.failureSignatureCounts.clear()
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

      api.onAfterModelStep((event) => {
        // Only intercept when the agent is attempting to finish (no tool calls in this step).
        if (event.step.toolResults.length > 0) return
        const state = getState(event.sessionId)
        if (state.modifiedFiles.size === 0) return

        const fileList = [...state.modifiedFiles].sort().join(', ')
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
  maxCodeChars: number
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
    const header = `=== ${displayPath} ===\n`
    const remaining = maxCodeChars - used - header.length - 4
    if (remaining <= 64) break
    const body =
      content.length <= remaining ? content : `${content.slice(0, remaining - 16)}\n[...truncated]`
    const block = `${header}${body}`
    blocks.push(block)
    used += block.length + 2
  }
  return blocks.join('\n\n')
}

const SPEC_CRITIC_SYSTEM_PROMPT = [
  'You are an independent, strictly factual code specification auditor. Be concise and output JSON immediately.',
  'Compare the modified source files against EVERY numbered requirement and edge case stated in the user task.',
  'Specifically trace concrete code bugs visible in the implementation: floating-point precision drift across repeated fractional increments, exact boundary inequalities (<= vs <), empty-input edge cases, line-ending and EOF newline preservation, missing error throws or wrong error classes, escaping/quoting bugs, cycle or missing-reference detection, prototype key hazards, and deterministic ordering.',
  'Do NOT report style preferences, comments, or speculative concerns not grounded in the task specification.',
  'Respond with ONLY valid JSON matching:',
  '{"verdict":"PASS","gaps":[]}',
  'or:',
  '{"verdict":"GAP","gaps":[{"requirement":"short req ref","file":"path","defect":"exact code defect and minimal fix"}]}'
].join('\n')

/**
 * Budget-gated, single-shot, tool-free L3 Diff Critic (`arXiv:2610.34577`).
 * Runs in an isolated prompt with zero assistant chain-of-thought (eliminating confirmation bias),
 * fires at most once when tests pass quickly on the first verification pass and budget headroom
 * is comfortable, records its own telemetry span/usage transparently, and fails open on error/timeout.
 */
function createSpecCriticExtension(options: SpecCriticOptions): Extension {
  const minRemainingBudgetFraction = options.minRemainingBudgetFraction ?? 0.45
  const minRemainingSteps = options.minRemainingSteps ?? 3
  const maxPriorVerifyPasses = options.maxPriorVerifyPasses ?? 1
  const maxCodeChars = options.maxCodeChars ?? 14_000
  const criticTimeoutMs = options.criticTimeoutMs ?? 25_000
  const thinkingEffort = options.thinkingEffort ?? 'low'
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
            VERIFY_SUITE_CMD_PATTERN.test(parsed.data.command) &&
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
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state || state.criticRan || state.modifiedFiles.size === 0) return
        if (state.dirtySinceLastVerify || !state.promptText.trim()) return
        // Skip critic when the agent already ran multiple passing verification iterations.
        if (state.verifyPassCount > maxPriorVerifyPasses) return

        if (
          options.maxSteps !== undefined &&
          options.maxSteps - Math.max(1, state.stepCount) < minRemainingSteps
        ) {
          return
        }

        let effectiveTimeoutMs = criticTimeoutMs
        if (options.budgetMs !== undefined && options.budgetMs > 0) {
          const elapsed = performance.now() - state.startedAtMs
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
        const codeBundle = await readModifiedFilesForCritic(state.modifiedFiles, maxCodeChars)
        if (!codeBundle) return

        const criticController = new AbortController()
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
        }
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
  createSpecCriticExtension,
  createVerificationGateExtension
}
export type {
  EditFeedbackAndBreakerOptions,
  FrontierHarnessExtensionOptions,
  LocalContextSnapshotOptions,
  SpecCriticOptions,
  VerificationGateOptions
}
