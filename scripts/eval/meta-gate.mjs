import { spawnSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_ALLOWED_HARNESS_PREFIXES = Object.freeze([
  'packages/coding-agent/src/',
  'packages/agent-runtime/src/',
  'packages/plugin-code-mode/src/',
  'packages/plugin-context/src/',
  'packages/plugin-governance/src/',
  'packages/plugin-knowledge/src/',
  'packages/plugin-subagents/src/'
])

const DEFAULT_EVAL_PROTECTED_PREFIXES = Object.freeze(['packages/eval/', 'scripts/eval/'])

const HARD_PROTECTED_PREFIXES = Object.freeze(['.github/workflows/'])

const PROTECTED_TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mjs)$/i
const PROTECTED_FORMAL_FILE_RE = /\.(?:tla|cfg)$/i
const MAX_STEP_LOG_CHARS = 4_000

function normalizeRepoPath(rawPath) {
  const slashed = String(rawPath).trim().replaceAll('\\', '/')
  if (!slashed) return ''
  const stripped = slashed.replace(/^(?:\.\/)+/, '')
  if (!stripped || stripped.startsWith('/')) return stripped
  const normalized = posix.normalize(stripped)
  if (normalized === '.') return ''
  return normalized
}

function normalizeAllowedPrefix(rawPrefix) {
  const normalized = normalizeRepoPath(rawPrefix)
  if (!normalized || normalized.startsWith('/') || normalized.startsWith('..')) return null
  return normalized.endsWith('/') ? normalized : `${normalized}/`
}

function matchesPrefix(filePath, prefixes) {
  return prefixes.some((prefix) => filePath.startsWith(prefix))
}

function isHardProtectedFile(filePath) {
  if (filePath === 'package.json' || filePath.endsWith('/package.json')) return true
  if (matchesPrefix(filePath, HARD_PROTECTED_PREFIXES)) return true
  if (PROTECTED_FORMAL_FILE_RE.test(filePath)) return true
  return false
}

function isEvalProtectedFile(filePath) {
  if (matchesPrefix(filePath, DEFAULT_EVAL_PROTECTED_PREFIXES)) return true
  if (PROTECTED_TEST_FILE_RE.test(filePath)) return true
  return false
}

/**
 * Evaluates modified/untracked files against the three-way separation Meta-Harness
 * write-scope guard (editable harness surface vs. frozen graders/tests/specs vs. host).
 * Fails closed on any forbidden file, traversal/absolute path, or out-of-scope file.
 */
function evaluateMetaWriteScope(changedFiles, options = {}) {
  const allowEvalEdits = options?.allowEvalEdits === true
  const rawAllowedPrefixes = options?.allowedPrefixes ?? DEFAULT_ALLOWED_HARNESS_PREFIXES
  const normalizedAllowedPrefixes = rawAllowedPrefixes
    .map(normalizeAllowedPrefix)
    .filter((prefix) => prefix !== null)
  const effectiveAllowedPrefixes = allowEvalEdits
    ? [...normalizedAllowedPrefixes, ...DEFAULT_EVAL_PROTECTED_PREFIXES]
    : normalizedAllowedPrefixes

  const forbiddenFiles = []
  const outOfScopeFiles = []
  const seen = new Set()

  for (const rawFile of changedFiles) {
    const normalized = normalizeRepoPath(rawFile)
    if (!normalized) {
      if (!seen.has(String(rawFile))) {
        seen.add(String(rawFile))
        outOfScopeFiles.push(String(rawFile))
      }
      continue
    }
    if (seen.has(normalized)) continue
    seen.add(normalized)

    // Absolute or parent-escaping paths always fail closed as out-of-scope.
    if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) {
      outOfScopeFiles.push(normalized)
      continue
    }

    if (isHardProtectedFile(normalized)) {
      forbiddenFiles.push(normalized)
      continue
    }

    if (!allowEvalEdits && isEvalProtectedFile(normalized)) {
      forbiddenFiles.push(normalized)
      continue
    }

    if (!matchesPrefix(normalized, effectiveAllowedPrefixes)) {
      outOfScopeFiles.push(normalized)
    }
  }

  return {
    passed: forbiddenFiles.length === 0 && outOfScopeFiles.length === 0,
    forbiddenFiles,
    outOfScopeFiles
  }
}

function parseMetaGateArgs(argv) {
  const args = {
    baseRef: 'HEAD',
    allowEvalEdits: false,
    skipTla: false,
    diffBase: undefined,
    diffCandidate: undefined,
    out: 'meta-gate-verdict.json',
    cwd: process.cwd()
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    const next = argv[index + 1]
    if (token === '--allow-eval-edits') {
      args.allowEvalEdits = true
    } else if (token === '--skip-tla') {
      args.skipTla = true
    } else if (token === '--base-ref' && next) {
      args.baseRef = next
      index += 1
    } else if (token === '--diff-base' && next) {
      args.diffBase = next
      index += 1
    } else if (token === '--diff-candidate' && next) {
      args.diffCandidate = next
      index += 1
    } else if (token === '--out' && next) {
      args.out = next
      index += 1
    } else if (token === '--cwd' && next) {
      args.cwd = next
      index += 1
    }
  }
  return args
}

function truncateTail(text) {
  if (!text) return ''
  if (text.length <= MAX_STEP_LOG_CHARS) return text.trim()
  return `...[truncated]\n${text.slice(-MAX_STEP_LOG_CHARS).trim()}`
}

function runCommandStep(id, name, command, commandArgs, cwd) {
  const startedAt = Date.now()
  const result = spawnSync(command, commandArgs, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
  const durationMs = Date.now() - startedAt
  const exitCode = result.status ?? 1
  const errorMessage = result.error ? result.error.message : undefined
  const passed = result.error === undefined && exitCode === 0
  return {
    id,
    name,
    command: `${command} ${commandArgs.join(' ')}`,
    status: passed ? 'passed' : 'failed',
    exitCode,
    durationMs,
    stdoutTail: truncateTail(result.stdout ?? ''),
    stderrTail: truncateTail(errorMessage ?? result.stderr ?? '')
  }
}

function collectGitChangedFiles(cwd, baseRef) {
  if (!baseRef || baseRef.startsWith('-')) {
    return { ok: false, error: `Invalid --base-ref value: "${baseRef}"`, files: [] }
  }
  const diffResult = spawnSync('git', ['diff', '--name-only', baseRef, '--'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024
  })
  if (diffResult.error || diffResult.status !== 0) {
    const reason =
      diffResult.error?.message ??
      (diffResult.stderr?.trim() || `git diff --name-only ${baseRef} failed`)
    return { ok: false, error: reason, files: [] }
  }

  const untrackedResult = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024
  })
  if (untrackedResult.error || untrackedResult.status !== 0) {
    const reason =
      untrackedResult.error?.message ??
      (untrackedResult.stderr?.trim() || 'git ls-files --others --exclude-standard failed')
    return { ok: false, error: reason, files: [] }
  }

  const parseLines = (raw) =>
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)

  const combined = [
    ...new Set([
      ...parseLines(diffResult.stdout ?? ''),
      ...parseLines(untrackedResult.stdout ?? '')
    ])
  ]
  return { ok: true, error: undefined, files: combined }
}

function buildHumanReviewSummary(verdict) {
  const lines = [
    `Meta-Harness Gate: ${verdict.passed ? 'PASSED (ready for human review)' : 'FAILED (blocked)'}`,
    `Base ref: ${verdict.baseRef} | Changed files: ${verdict.changedFiles.length} | allowEvalEdits: ${verdict.allowEvalEdits}`,
    'Auto-merge/commit: disabled (human review required)'
  ]
  if (verdict.writeScope.forbiddenFiles.length > 0) {
    lines.push(`Forbidden files: ${verdict.writeScope.forbiddenFiles.join(', ')}`)
  }
  if (verdict.writeScope.outOfScopeFiles.length > 0) {
    lines.push(`Out-of-scope files: ${verdict.writeScope.outOfScopeFiles.join(', ')}`)
  }
  for (const step of verdict.steps) {
    lines.push(`- [${step.status.toUpperCase()}] ${step.id}: ${step.name}`)
  }
  return lines.join('\n')
}

async function writeVerdictFile(outPath, verdict) {
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, `${JSON.stringify(verdict, null, 2)}\n`, 'utf8')
}

/**
 * Executes the Meta-Harness fail-closed gate pipeline and writes a human-review
 * verdict JSON. Never runs git merge, commit, or push.
 */
async function runMetaGate(rawOptions) {
  const cwd = resolve(rawOptions.cwd ?? process.cwd())
  const baseRef = rawOptions.baseRef ?? 'HEAD'
  const allowEvalEdits = rawOptions.allowEvalEdits === true
  const skipTla = rawOptions.skipTla === true
  const diffBase = rawOptions.diffBase
  const diffCandidate = rawOptions.diffCandidate
  const outPath = resolve(cwd, rawOptions.out ?? 'meta-gate-verdict.json')
  const steps = []

  // Validate diff argument pairing up front (fail-closed on partial flags).
  if ((diffBase && !diffCandidate) || (!diffBase && diffCandidate)) {
    const verdict = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      passed: false,
      humanReviewRequired: true,
      autoMerged: false,
      autoCommitted: false,
      baseRef,
      allowEvalEdits,
      changedFiles: [],
      writeScope: { passed: false, forbiddenFiles: [], outOfScopeFiles: [] },
      steps: [
        {
          id: 'step0_args',
          name: 'CLI argument validation',
          status: 'failed',
          durationMs: 0,
          stderrTail: 'Both --diff-base and --diff-candidate must be provided together.'
        }
      ],
      humanReviewSummary: ''
    }
    verdict.humanReviewSummary = buildHumanReviewSummary(verdict)
    await writeVerdictFile(outPath, verdict)
    return { verdict, outPath }
  }

  // Step 0: Three-way separation write-scope check (fail-fast).
  const step0StartedAt = Date.now()
  const gitState = collectGitChangedFiles(cwd, baseRef)
  if (!gitState.ok) {
    steps.push({
      id: 'step0_write_scope',
      name: 'Three-way separation write-scope allowlist',
      status: 'failed',
      durationMs: Date.now() - step0StartedAt,
      stderrTail: gitState.error ?? 'Failed to inspect git working tree'
    })
    const verdict = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      passed: false,
      humanReviewRequired: true,
      autoMerged: false,
      autoCommitted: false,
      baseRef,
      allowEvalEdits,
      changedFiles: [],
      writeScope: { passed: false, forbiddenFiles: [], outOfScopeFiles: [] },
      steps,
      humanReviewSummary: ''
    }
    verdict.humanReviewSummary = buildHumanReviewSummary(verdict)
    await writeVerdictFile(outPath, verdict)
    return { verdict, outPath }
  }

  const writeScope = evaluateMetaWriteScope(gitState.files, { allowEvalEdits })
  steps.push({
    id: 'step0_write_scope',
    name: 'Three-way separation write-scope allowlist',
    status: writeScope.passed ? 'passed' : 'failed',
    durationMs: Date.now() - step0StartedAt,
    details: {
      changedCount: gitState.files.length,
      forbiddenCount: writeScope.forbiddenFiles.length,
      outOfScopeCount: writeScope.outOfScopeFiles.length
    }
  })

  if (!writeScope.passed) {
    const verdict = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      passed: false,
      humanReviewRequired: true,
      autoMerged: false,
      autoCommitted: false,
      baseRef,
      allowEvalEdits,
      changedFiles: gitState.files,
      writeScope,
      steps,
      humanReviewSummary: ''
    }
    verdict.humanReviewSummary = buildHumanReviewSummary(verdict)
    await writeVerdictFile(outPath, verdict)
    return { verdict, outPath }
  }

  // Step 1: Zero-cost deterministic gates.
  const step1Checks = [
    [
      'step1_typecheck',
      'Typecheck @mico/coding-agent',
      'pnpm',
      ['--filter', '@mico/coding-agent', 'typecheck']
    ],
    [
      'step1_typecheck_runtime',
      'Typecheck @mico/agent-runtime',
      'pnpm',
      ['--filter', '@mico/agent-runtime', 'typecheck']
    ],
    [
      'step1_typecheck_eval',
      'Typecheck @mico/eval',
      'pnpm',
      ['--filter', '@mico/eval', 'typecheck']
    ],
    [
      'step1_negative_control',
      'Negative control grader verification',
      'pnpm',
      ['eval', '--suite', 'negative-control']
    ],
    [
      'step1_subsystem_offline',
      'Offline subsystem evaluation suite',
      'pnpm',
      ['eval', '--suite', 'subsystem-offline']
    ]
  ]

  let step1Passed = true
  for (const [id, name, cmd, cmdArgs] of step1Checks) {
    const step = runCommandStep(id, name, cmd, cmdArgs, cwd)
    steps.push(step)
    if (step.status !== 'passed') step1Passed = false
  }

  if (skipTla) {
    steps.push({
      id: 'step1_verify_tla',
      name: 'Formal TLA+ model checking',
      status: 'skipped',
      durationMs: 0,
      reason: '--skip-tla specified'
    })
  } else {
    const tlaStep = runCommandStep(
      'step1_verify_tla',
      'Formal TLA+ model checking',
      'pnpm',
      ['verify:tla'],
      cwd
    )
    steps.push(tlaStep)
    if (tlaStep.status !== 'passed') step1Passed = false
  }

  // Step 2: Optional paired Efficiency Gate via scripts/eval/run.mjs --diff.
  let step2Passed = true
  if (diffBase && diffCandidate) {
    if (!step1Passed) {
      steps.push({
        id: 'step2_efficiency_gate',
        name: 'Paired report efficiency gate (--diff)',
        status: 'skipped',
        durationMs: 0,
        reason: 'Skipped because Step 1 deterministic gates failed'
      })
    } else {
      const runEvalScript = fileURLToPath(new URL('./run.mjs', import.meta.url))
      const diffStep = runCommandStep(
        'step2_efficiency_gate',
        'Paired report efficiency gate (--diff)',
        'node',
        [runEvalScript, '--diff', resolve(cwd, diffBase), resolve(cwd, diffCandidate)],
        cwd
      )
      steps.push(diffStep)
      if (diffStep.status !== 'passed') step2Passed = false
    }
  } else {
    steps.push({
      id: 'step2_efficiency_gate',
      name: 'Paired report efficiency gate (--diff)',
      status: 'skipped',
      durationMs: 0,
      reason: 'No --diff-base / --diff-candidate pair supplied'
    })
  }

  const passed = writeScope.passed && step1Passed && step2Passed
  const verdict = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    passed,
    humanReviewRequired: true,
    autoMerged: false,
    autoCommitted: false,
    baseRef,
    allowEvalEdits,
    changedFiles: gitState.files,
    writeScope,
    steps,
    humanReviewSummary: ''
  }
  verdict.humanReviewSummary = buildHumanReviewSummary(verdict)
  await writeVerdictFile(outPath, verdict)
  return { verdict, outPath }
}

async function main() {
  const args = parseMetaGateArgs(process.argv.slice(2))
  const { verdict, outPath } = await runMetaGate(args)
  console.log(verdict.humanReviewSummary)
  console.log(`Verdict written to: ${outPath}`)
  if (!verdict.passed) {
    process.exitCode = 1
  }
}

const isCliEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isCliEntry) {
  main().catch((error) => {
    const message = error instanceof Error ? error.stack || error.message : String(error)
    console.error(message)
    process.exitCode = 1
  })
}

export {
  DEFAULT_ALLOWED_HARNESS_PREFIXES,
  DEFAULT_EVAL_PROTECTED_PREFIXES,
  evaluateMetaWriteScope,
  parseMetaGateArgs,
  runMetaGate
}
