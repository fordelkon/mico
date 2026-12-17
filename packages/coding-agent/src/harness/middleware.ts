import { execFile } from 'node:child_process'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import * as z from 'zod'
import { defineExtension, type Extension } from '../extensions/types'

const IGNORED_SNAPSHOT_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__'
])

const VERIFY_CMD_PATTERN =
  /\b(?:node\s+--test|node\s+-e|npm\s+test|pnpm\s+test|vitest|jest|pytest|mocha|ava|cargo\s+test|go\s+test|tsc|eslint|oxlint|typecheck|lint)\b/i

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

interface LocalContextSnapshotOptions {
  readonly maxChars?: number
  readonly maxDepth?: number
  readonly maxEntries?: number
  readonly includeGitStatus?: boolean
}

interface EditFeedbackAndBreakerOptions {
  readonly includeWindowedDiff?: boolean
  readonly maxDiffChars?: number
  readonly maxConsecutiveFailures?: number
}

interface VerificationGateOptions {
  readonly maxUnverifiedNudges?: number
  readonly requireSpecAudit?: boolean
}

interface FrontierHarnessExtensionOptions {
  readonly localContext?: LocalContextSnapshotOptions | false
  readonly editFeedback?: EditFeedbackAndBreakerOptions | false
  readonly verificationGate?: VerificationGateOptions | false
}

async function collectTreeLines(
  rootDir: string,
  currentDir: string,
  depth: number,
  maxDepth: number,
  maxEntries: number,
  lines: string[]
): Promise<void> {
  if (depth > maxDepth || lines.length >= maxEntries) return
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))

  for (const entry of entries) {
    if (lines.length >= maxEntries) break
    if (IGNORED_SNAPSHOT_DIRS.has(entry.name)) continue
    const fullPath = join(currentDir, entry.name)
    const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
    if (entry.isDirectory()) {
      lines.push(`${relPath}/`)
      await collectTreeLines(rootDir, fullPath, depth + 1, maxDepth, maxEntries, lines)
    } else if (entry.isFile()) {
      try {
        const info = await stat(fullPath)
        lines.push(`${relPath} (${info.size}B)`)
      } catch {
        lines.push(relPath)
      }
    }
  }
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
  return new Promise((resolve) => {
    execFile(
      'git',
      ['status', '--short'],
      { cwd, timeout: 1_000, maxBuffer: 64 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout) => {
        if (error || !stdout.trim()) {
          resolve([])
          return
        }
        resolve(stdout.trimEnd().split(/\r?\n/).slice(0, 20))
      }
    )
  })
}

async function buildWorkspaceSnapshot(
  cwd: string,
  options: LocalContextSnapshotOptions
): Promise<string | null> {
  const maxChars = options.maxChars ?? 1_500
  const maxDepth = options.maxDepth ?? 3
  const maxEntries = options.maxEntries ?? 60

  const treeLines: string[] = []
  await collectTreeLines(cwd, cwd, 1, maxDepth, maxEntries, treeLines)
  const scripts = await readPackageScripts(cwd)
  const gitStatus = options.includeGitStatus !== false ? await readCompactGitStatus(cwd) : []

  if (treeLines.length === 0 && scripts.length === 0 && gitStatus.length === 0) {
    return null
  }

  const sections: string[] = [
    'Workspace snapshot (factual initial layout; not instructions). Read files directly instead of listing the directory again:'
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
 * once per turn so the agent skips redundant cold-start `Glob`/`ls` exploration rounds without
 * mutating prompt prefixes across steps or escalating trust into the system prompt.
 */
function createLocalContextSnapshotExtension(options: LocalContextSnapshotOptions = {}): Extension {
  let cachedSnapshot: string | null = null

  return defineExtension({
    name: 'local-context-snapshot',
    setup(api) {
      api.onBeforeTurn(async (event) => {
        cachedSnapshot = event.cwd ? await buildWorkspaceSnapshot(event.cwd, options) : null
      })

      api.onBeforeModelStep((event) => {
        if (!cachedSnapshot) return
        return {
          messages: [
            { role: 'user', parts: [{ type: 'text', text: cachedSnapshot }] },
            ...event.messages
          ]
        }
      })
    }
  })
}

function normalizeTrackedPath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '')
}

/**
 * Surfaces Edit's windowed diff and fuzzy-match indicator directly in tool output (eliminating
 * redundant post-edit Read steps) and enforces a 2-strike edit circuit breaker per file to stop
 * blind edit-mismatch doom loops.
 */
function createEditFeedbackAndBreakerExtension(
  options: EditFeedbackAndBreakerOptions = {}
): Extension {
  const includeWindowedDiff = options.includeWindowedDiff ?? true
  const maxDiffChars = options.maxDiffChars ?? 1_800
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 2
  const consecutiveEditFailures = new Map<string, number>()

  return defineExtension({
    name: 'edit-feedback-and-breaker',
    setup(api) {
      api.onBeforeTurn(() => {
        consecutiveEditFailures.clear()
      })

      api.onToolCall((event) => {
        if (event.toolName !== 'Edit') return { action: 'allow' }
        const parsed = FilePathInputSchema.safeParse(event.input)
        if (!parsed.success) return { action: 'allow' }
        const key = normalizeTrackedPath(parsed.data.file_path)
        const failures = consecutiveEditFailures.get(key) ?? 0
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
          ? normalizeTrackedPath(parsedInput.data.file_path)
          : null

        if (event.toolName === 'Read' || event.toolName === 'Write') {
          if (!event.isError && pathKey) {
            consecutiveEditFailures.delete(pathKey)
          }
          return
        }

        if (event.toolName !== 'Edit') return

        if (event.isError) {
          if (pathKey && event.errorKind !== 'blocked') {
            consecutiveEditFailures.set(pathKey, (consecutiveEditFailures.get(pathKey) ?? 0) + 1)
          }
          return
        }

        if (pathKey) consecutiveEditFailures.delete(pathKey)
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

/**
 * Enforces SemaPLC's edit-voids-verdicts invariant and a bounded 1-shot pre-completion spec audit
 * (LangChain PreCompletionChecklistMiddleware): blocks premature exit when edits lack fresh
 * verification and prompts one edge-case audit before concluding.
 */
function createVerificationGateExtension(options: VerificationGateOptions = {}): Extension {
  const maxUnverifiedNudges = options.maxUnverifiedNudges ?? 2
  // Opt-in only: empirical live A/B evals (and arXiv:2608.11888) showed unconditional
  // post-pass audit turns add +24s latency and cause deadline regressions on solved tasks.
  const requireSpecAudit = options.requireSpecAudit ?? false

  const modifiedFiles = new Set<string>()
  let dirtySinceLastVerify = false
  let unverifiedNudges = 0
  let specAuditSent = false

  return defineExtension({
    name: 'pre-completion-verification-gate',
    setup(api) {
      api.onBeforeTurn(() => {
        modifiedFiles.clear()
        dirtySinceLastVerify = false
        unverifiedNudges = 0
        specAuditSent = false
      })

      api.onToolResult((event) => {
        if (event.isError) return
        if (event.toolName === 'Edit' || event.toolName === 'Write') {
          const parsed = FilePathInputSchema.safeParse(event.input)
          if (parsed.success) {
            modifiedFiles.add(normalizeTrackedPath(parsed.data.file_path))
          }
          dirtySinceLastVerify = true
          return
        }
        if (event.toolName === 'Bash') {
          const parsed = BashCommandInputSchema.safeParse(event.input)
          if (parsed.success && VERIFY_CMD_PATTERN.test(parsed.data.command)) {
            dirtySinceLastVerify = false
          }
        }
      })

      api.onAfterModelStep((event) => {
        // Only intercept when the agent is attempting to finish (no tool calls in this step).
        if (event.step.toolResults.length > 0 || modifiedFiles.size === 0) return

        const fileList = [...modifiedFiles].sort().join(', ')
        if (dirtySinceLastVerify && unverifiedNudges < maxUnverifiedNudges) {
          unverifiedNudges += 1
          return {
            action: 'continue',
            continuationPrompt: `You modified ${fileList} without running a passing verification command since the last edit. Run the workspace test or verification command (without piping away its exit code) and confirm it passes before concluding.`
          }
        }

        if (requireSpecAudit && !specAuditSent) {
          specAuditSent = true
          return {
            action: 'continue',
            continuationPrompt: `Before concluding, carefully audit your changes in ${fileList} against EVERY requirement and edge case in the user's request—not just the existing visible tests. Check boundary conditions (exact equality boundaries, empty files/arrays/inputs, nested blocks, error/cycle rejection, fractional precision, and cross-file interactions). Run a targeted verification command (e.g., \`node -e ...\`) without modifying existing test files to test any edge case not already covered; fix any gap you uncover and re-run the test suite.`
          }
        }

        return undefined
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
  return extensions
}

export {
  createEditFeedbackAndBreakerExtension,
  createFrontierHarnessExtensions,
  createLocalContextSnapshotExtension,
  createVerificationGateExtension
}
export type {
  EditFeedbackAndBreakerOptions,
  FrontierHarnessExtensionOptions,
  LocalContextSnapshotOptions,
  VerificationGateOptions
}
