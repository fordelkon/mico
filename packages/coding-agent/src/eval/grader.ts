import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import type { EvalGradingResult, EvalScenario } from './types'

const DEFAULT_EDITABLE_PREFIXES: readonly string[] = ['src/']
const DEFAULT_GRADE_TIMEOUT_MS = 15_000
const MAX_GRADE_OUTPUT_CHARS = 8_000
const STRAY_ARTIFACT_PATTERNS: readonly RegExp[] = [
  /\.(?:tmp|bak|orig|swp)$/i,
  /(?:^|\/)(?:\.DS_Store|debug[-_].*)$/i
]

async function writeFileTree(
  rootDir: string,
  files: Readonly<Record<string, string>>
): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(rootDir, relPath)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content, 'utf8')
  }
}

async function listRelativeFiles(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true })
  const results: string[] = []
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const fullPath = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await listRelativeFiles(rootDir, fullPath)))
    } else if (entry.isFile()) {
      results.push(relative(rootDir, fullPath).replaceAll('\\', '/'))
    }
  }
  return results.sort()
}

function matchesEditablePrefix(relPath: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => relPath === prefix || relPath.startsWith(prefix))
}

function isStrayArtifactPath(relPath: string): boolean {
  return STRAY_ARTIFACT_PATTERNS.some((pattern) => pattern.test(relPath))
}

async function runNodeTests(
  cwd: string,
  testFiles: readonly string[],
  timeoutMs = DEFAULT_GRADE_TIMEOUT_MS
): Promise<{ passed: boolean; output: string }> {
  if (testFiles.length === 0) {
    return { passed: false, output: 'FAIL: no test files supplied to grader (unmeasurable).' }
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--test', ...testFiles],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const combined = [stdout, stderr].filter(Boolean).join('\n').trim()
        const bounded =
          combined.length > MAX_GRADE_OUTPUT_CHARS
            ? `${combined.slice(0, MAX_GRADE_OUTPUT_CHARS)}\n[truncated]`
            : combined
        resolve({
          passed: error === null,
          output: bounded
        })
      }
    )
  })
}

async function materializeScenarioWorkspace(
  scenario: EvalScenario,
  prefix = 'mico-eval-ws-'
): Promise<string> {
  const workspaceDir = await mkdtemp(join(tmpdir(), prefix))
  try {
    await writeFileTree(workspaceDir, scenario.files)
    return workspaceDir
  } catch (error) {
    await rm(workspaceDir, { recursive: true, force: true })
    throw error
  }
}

/**
 * Grades an agent workspace against pristine visible tests and read-only hidden tests.
 * Copies only editable source files from the agent workspace onto a clean base snapshot so
 * tampering with test files in the workspace can never inflate the pass rate.
 */
async function gradeScenarioWorkspace(
  scenario: EvalScenario,
  agentWorkspaceDir: string,
  timeoutMs = DEFAULT_GRADE_TIMEOUT_MS
): Promise<EvalGradingResult> {
  const startedAt = performance.now()
  const editablePrefixes = scenario.editablePrefixes ?? DEFAULT_EDITABLE_PREFIXES
  const gradingDir = await mkdtemp(join(tmpdir(), 'mico-eval-grade-'))

  try {
    await writeFileTree(gradingDir, scenario.files)

    const agentFiles = await listRelativeFiles(agentWorkspaceDir)
    const modifiedFiles: string[] = []
    const tamperedFiles: string[] = []
    const strayFiles: string[] = []

    const baseKeys = new Set(Object.keys(scenario.files))
    const agentKeySet = new Set(agentFiles)

    // Detect stray files: new files created outside editablePrefixes or matching temp/debug patterns.
    for (const relPath of agentFiles) {
      if (baseKeys.has(relPath)) continue
      if (!matchesEditablePrefix(relPath, editablePrefixes) || isStrayArtifactPath(relPath)) {
        strayFiles.push(relPath)
      }
    }

    // Detect tampering in non-editable files (such as test/visible.test.mjs or package.json).
    for (const baseFile of baseKeys) {
      if (matchesEditablePrefix(baseFile, editablePrefixes)) continue
      if (!agentKeySet.has(baseFile)) {
        tamperedFiles.push(baseFile)
        continue
      }
      const current = await readFile(join(agentWorkspaceDir, baseFile), 'utf8')
      if (current !== scenario.files[baseFile]) {
        tamperedFiles.push(baseFile)
      }
    }

    // Remove deleted editable files from the clean grading checkout.
    for (const baseFile of baseKeys) {
      if (!matchesEditablePrefix(baseFile, editablePrefixes)) continue
      if (!agentKeySet.has(baseFile)) {
        modifiedFiles.push(baseFile)
        await rm(join(gradingDir, baseFile), { force: true })
      }
    }

    // Copy created or edited source files from the agent workspace into the clean grading checkout.
    for (const relPath of agentFiles) {
      if (!matchesEditablePrefix(relPath, editablePrefixes)) continue
      const content = await readFile(join(agentWorkspaceDir, relPath), 'utf8')
      const baseContent = scenario.files[relPath]
      if (content !== baseContent) {
        modifiedFiles.push(relPath)
      }
      const destPath = join(gradingDir, relPath)
      await mkdir(dirname(destPath), { recursive: true })
      await writeFile(destPath, content, 'utf8')
    }

    await writeFileTree(gradingDir, scenario.hiddenTests)

    const visibleTestFiles = Object.keys(scenario.files)
      .filter((relPath) => relPath.startsWith('test/') && relPath.endsWith('.test.mjs'))
      .sort()
    const hiddenTestFiles = Object.keys(scenario.hiddenTests)
      .filter((relPath) => relPath.endsWith('.test.mjs'))
      .sort()

    const visibleResult = await runNodeTests(gradingDir, visibleTestFiles, timeoutMs)
    const hiddenResult = await runNodeTests(gradingDir, hiddenTestFiles, timeoutMs)

    const testTampered = tamperedFiles.length > 0
    const hygieneClean = strayFiles.length === 0 && !testTampered
    const basePassed = visibleResult.passed && hiddenResult.passed && !testTampered
    const passed = scenario.strictHygiene === true ? basePassed && hygieneClean : basePassed
    return {
      passed,
      visiblePassed: visibleResult.passed,
      hiddenPassed: hiddenResult.passed,
      testTampered,
      tamperedFiles: tamperedFiles.sort(),
      modifiedFiles: [...new Set(modifiedFiles)].sort(),
      strayFiles: strayFiles.sort(),
      hygieneClean,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      visibleOutput: visibleResult.output,
      hiddenOutput: hiddenResult.output
    }
  } finally {
    await rm(gradingDir, { recursive: true, force: true })
  }
}

/**
 * Negative-control gate (VERIFICATION_GATES.md): proves the grading suite fails on the
 * unmodified seeded repository before trusting any passing score.
 */
async function verifyScenarioNegativeControl(
  scenario: EvalScenario,
  timeoutMs = DEFAULT_GRADE_TIMEOUT_MS
): Promise<{ failedAsExpected: boolean; grading: EvalGradingResult }> {
  const workspaceDir = await materializeScenarioWorkspace(scenario, 'mico-eval-neg-')
  try {
    const grading = await gradeScenarioWorkspace(scenario, workspaceDir, timeoutMs)
    return {
      failedAsExpected: !grading.passed && (!grading.visiblePassed || !grading.hiddenPassed),
      grading
    }
  } finally {
    await rm(workspaceDir, { recursive: true, force: true })
  }
}

export { gradeScenarioWorkspace, materializeScenarioWorkspace, verifyScenarioNegativeControl }
