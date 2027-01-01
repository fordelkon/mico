import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'

const execFileAsync = promisify(execFile)

interface MetaWriteScopeOptions {
  readonly allowEvalEdits?: boolean
  readonly allowedPrefixes?: readonly string[]
}

interface MetaWriteScopeResult {
  readonly passed: boolean
  readonly forbiddenFiles: readonly string[]
  readonly outOfScopeFiles: readonly string[]
}

interface MetaGateCliArgs {
  readonly baseRef: string
  readonly allowEvalEdits: boolean
  readonly skipTla: boolean
  readonly diffBase: string | undefined
  readonly diffCandidate: string | undefined
  readonly out: string
  readonly cwd: string
}

interface MetaGateModule {
  readonly evaluateMetaWriteScope: (
    changedFiles: readonly string[],
    options?: MetaWriteScopeOptions
  ) => MetaWriteScopeResult
  readonly parseMetaGateArgs: (argv: readonly string[]) => MetaGateCliArgs
}

const VerdictFileSchema = z.object({
  schemaVersion: z.literal(1),
  passed: z.boolean(),
  humanReviewRequired: z.literal(true),
  autoMerged: z.literal(false),
  autoCommitted: z.literal(false),
  baseRef: z.string(),
  allowEvalEdits: z.boolean(),
  changedFiles: z.array(z.string()),
  writeScope: z.object({
    passed: z.boolean(),
    forbiddenFiles: z.array(z.string()),
    outOfScopeFiles: z.array(z.string())
  }),
  steps: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['passed', 'failed', 'skipped'])
    })
  ),
  humanReviewSummary: z.string()
})

const META_GATE_SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../scripts/eval/meta-gate.mjs'
)

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function loadMetaGate(): Promise<MetaGateModule> {
  // SAFETY: scripts/eval/meta-gate.mjs is a repo-owned pure ESM module without a companion .d.ts;
  // test assertions below verify every exported contract.
  return (await import(pathToFileURL(META_GATE_SCRIPT).href)) as MetaGateModule
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd })
  return stdout.trim()
}

describe('meta-harness three-way separation write-scope gate', () => {
  it('user edits allowed harness directories when running meta-gate, then write scope passes', async () => {
    const { evaluateMetaWriteScope } = await loadMetaGate()

    const allowedChanges = [
      'packages/coding-agent/src/context/prompt/system-prompt.ts',
      'packages/coding-agent/src/tools/shell/bash-tool.ts',
      'packages/coding-agent/src/knowledge/search/hybrid-bm25.ts',
      'packages/coding-agent/src/create-agent-session.ts',
      'packages/coding-agent/src/context/provider-input.ts',
      'packages/coding-agent/src/extensions/builtin/verification-gate.ts',
      'packages/coding-agent/src/knowledge/skills/snapshot.ts',
      'packages/code-mode/src/sandbox/worker-host.ts'
    ]

    expect(evaluateMetaWriteScope(allowedChanges)).toEqual({
      passed: true,
      forbiddenFiles: [],
      outOfScopeFiles: []
    })

    // Windows slashes and leading ./ prefixes normalize cleanly to the same allowed harness paths.
    expect(
      evaluateMetaWriteScope([
        './packages/coding-agent/src/context/prompt/system-prompt.ts',
        'packages\\coding-agent\\src\\context\\budget\\estimator.ts'
      ])
    ).toEqual({
      passed: true,
      forbiddenFiles: [],
      outOfScopeFiles: []
    })
  })

  it('user modifies graders, tests, formal specs, workflows, or package.json when gating, then scope fails closed', async () => {
    const { evaluateMetaWriteScope } = await loadMetaGate()

    const forbiddenChanges = [
      'packages/eval/src/grader.ts',
      'scripts/eval/run.mjs',
      'packages/coding-agent/src/context/prompt/system-prompt.test.ts',
      'src/renderer/App.test.tsx',
      'scripts/lint/architecture.test.mjs',
      'docs/formal/LeaseProtocol.tla',
      'docs/formal/LeaseProtocol.cfg',
      '.github/workflows/ci.yml',
      'package.json',
      'packages/coding-agent/package.json'
    ]

    const verdict = evaluateMetaWriteScope(forbiddenChanges)
    expect(verdict.passed).toBe(false)
    expect(verdict.forbiddenFiles).toEqual(forbiddenChanges)
    expect(verdict.outOfScopeFiles).toEqual([])
  })

  it('user edits out-of-scope host directories or attempts path traversal when gating, then scope fails closed', async () => {
    const { evaluateMetaWriteScope } = await loadMetaGate()

    const verdict = evaluateMetaWriteScope([
      'src/main/ai/session/session-manager.ts',
      'packages/agent-core/src/loop/model-loop.ts',
      'packages/coding-agent/src/context/prompt/../../../../eval/src/grader.ts',
      'packages/coding-agent-evil/src/backdoor.ts',
      '/etc/passwd',
      '../outside-repo.ts'
    ])

    expect(verdict.passed).toBe(false)
    expect(verdict.forbiddenFiles).toEqual(['packages/eval/src/grader.ts'])
    expect(verdict.outOfScopeFiles).toEqual([
      'src/main/ai/session/session-manager.ts',
      'packages/agent-core/src/loop/model-loop.ts',
      'packages/coding-agent-evil/src/backdoor.ts',
      '/etc/passwd',
      '../outside-repo.ts'
    ])
  })

  it('user explicitly enables allowEvalEdits when updating graders or tests, then eval paths pass while hard guards hold', async () => {
    const { evaluateMetaWriteScope } = await loadMetaGate()

    expect(
      evaluateMetaWriteScope(
        [
          'packages/eval/src/grader.ts',
          'scripts/eval/run.mjs',
          'packages/coding-agent/src/context/prompt/system-prompt.test.ts'
        ],
        { allowEvalEdits: true }
      )
    ).toEqual({
      passed: true,
      forbiddenFiles: [],
      outOfScopeFiles: []
    })

    // Formal specs, CI workflows, package.json, and out-of-scope host dirs remain blocked even with allowEvalEdits.
    const stillBlocked = evaluateMetaWriteScope(
      [
        'docs/formal/LeaseProtocol.tla',
        '.github/workflows/ci.yml',
        'package.json',
        'src/main/index.ts'
      ],
      { allowEvalEdits: true }
    )
    expect(stillBlocked.passed).toBe(false)
    expect(stillBlocked.forbiddenFiles).toEqual([
      'docs/formal/LeaseProtocol.tla',
      '.github/workflows/ci.yml',
      'package.json'
    ])
    expect(stillBlocked.outOfScopeFiles).toEqual(['src/main/index.ts'])

    // Custom allowedPrefixes narrow the permitted harness surface.
    const narrowed = evaluateMetaWriteScope(
      [
        'packages/coding-agent/src/context/prompt/system-prompt.ts',
        'packages/coding-agent/src/context/provider-input.ts'
      ],
      { allowedPrefixes: ['packages/coding-agent/src/context/prompt'] }
    )
    expect(narrowed.passed).toBe(false)
    expect(narrowed.outOfScopeFiles).toEqual([
      'packages/coding-agent/src/context/provider-input.ts'
    ])
  })

  it('user runs meta-gate CLI when forbidden and out-of-scope edits exist, then Step 0 exits 1 and writes verdict', async () => {
    const repoDir = await makeTempDir('mico-meta-gate-repo-')
    const outDir = await makeTempDir('mico-meta-gate-out-')
    const verdictPath = join(outDir, 'meta-gate-verdict.json')

    await runGit(repoDir, ['init'])
    await runGit(repoDir, ['config', 'user.email', 'eval@example.invalid'])
    await runGit(repoDir, ['config', 'user.name', 'Eval Bot'])
    await mkdir(join(repoDir, 'packages/eval/src'), { recursive: true })
    await mkdir(join(repoDir, 'src/main'), { recursive: true })
    await writeFile(join(repoDir, 'packages/eval/src/grader.ts'), 'export {}\n')
    await runGit(repoDir, ['add', '.'])
    await runGit(repoDir, ['commit', '-m', 'init'])
    const headBefore = await runGit(repoDir, ['rev-parse', 'HEAD'])

    // Modify a protected grader file AND add an untracked out-of-scope file.
    await writeFile(join(repoDir, 'packages/eval/src/grader.ts'), 'export const tampered = true\n')
    await writeFile(join(repoDir, 'src/main/untracked.ts'), 'export const host = true\n')

    let exitCode = 0
    try {
      await execFileAsync('node', [
        META_GATE_SCRIPT,
        '--cwd',
        repoDir,
        '--base-ref',
        'HEAD',
        '--skip-tla',
        '--out',
        verdictPath
      ])
    } catch (error) {
      const code = z.object({ code: z.number() }).safeParse(error).data?.code
      exitCode = code ?? -1
    }

    expect(exitCode).toBe(1)

    const verdict = VerdictFileSchema.parse(JSON.parse(await readFile(verdictPath, 'utf8')))
    expect(verdict.passed).toBe(false)
    expect(verdict.autoMerged).toBe(false)
    expect(verdict.autoCommitted).toBe(false)
    expect(verdict.humanReviewRequired).toBe(true)
    expect(verdict.writeScope.passed).toBe(false)
    expect(verdict.writeScope.forbiddenFiles).toEqual(['packages/eval/src/grader.ts'])
    expect(verdict.writeScope.outOfScopeFiles).toEqual(['src/main/untracked.ts'])
    expect(verdict.steps).toHaveLength(1)
    expect(verdict.steps[0]).toMatchObject({ id: 'step0_write_scope', status: 'failed' })

    // Confirm the gate never auto-committed or mutated git HEAD.
    const headAfter = await runGit(repoDir, ['rev-parse', 'HEAD'])
    expect(headAfter).toBe(headBefore)
  })
})
