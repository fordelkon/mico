import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { evaluatePlanFenceBeforeAction } from '../../runtime/guards/plan-fence'
import {
  checkTaskMemoryDependencies,
  createTaskProgressTools,
  findStaleTaskDependencies,
  findStaleTaskDependenciesAsync,
  snapshotTaskDependencies,
  TaskProgressSchema,
  type TaskProgress
} from './task-progress-tool'

const temporaryPaths: string[] = []

async function createTemporaryWorkspace(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  temporaryPaths.push(path)
  return path
}

async function removeTemporaryPaths(): Promise<void> {
  await Promise.all(
    temporaryPaths.splice(0).map((path) =>
      rm(path, {
        force: true,
        recursive: true,
        maxRetries: process.platform === 'win32' ? 10 : 0,
        retryDelay: 100
      })
    )
  )
}

describe('task progress tools', () => {
  afterEach(() => removeTemporaryPaths())

  it('user references build and multi-language files when recording progress, then inferred dependencies capture all of them', async () => {
    const cwd = await createTemporaryWorkspace('mico-task-progress-infer-')
    const files = [
      'Makefile',
      'Dockerfile',
      'scripts/release.sh',
      'Cargo.toml',
      'src/main.c',
      'src/core.cpp',
      'include/api.h',
      'src/App.java',
      'lib/worker.rb',
      'src/Page.vue',
      'src/Card.svelte'
    ]
    for (const relPath of files) {
      await mkdir(join(cwd, relPath, '..'), { recursive: true })
      await writeFile(join(cwd, relPath), `content:${relPath}\n`, 'utf8')
    }

    const stamped = await snapshotTaskDependencies(
      {
        goal: 'Update Makefile, Dockerfile, scripts/release.sh, and Cargo.toml',
        completed: ['Inspected src/main.c, src/core.cpp, and include/api.h'],
        next: ['Port src/App.java, lib/worker.rb, src/Page.vue, and src/Card.svelte'],
        blockers: []
      },
      cwd
    )

    const recordedPaths = (stamped.dependencies ?? []).map((dep) => dep.file_path).sort()
    expect(recordedPaths).toEqual([...files].sort())
    expect(stamped.dependencies?.every((dep) => dep.sha256?.length === 64)).toBe(true)
    expect(
      stamped.dependencies?.every((dep) => dep.size !== undefined && dep.mtimeMs !== undefined)
    ).toBe(true)
  })

  it('user points a dependency symlink outside workspace when checking currency, then sync and async checks reject containment escape', async () => {
    const root = await createTemporaryWorkspace('mico-task-progress-symlink-')
    const cwd = join(root, 'workspace')
    await mkdir(cwd)
    const outsideFile = join(root, 'outside-secret.ts')
    await writeFile(outsideFile, 'export const secret = true\n', 'utf8')
    await symlink(outsideFile, join(cwd, 'escaped.ts'))

    const progress: TaskProgress = {
      goal: 'Check escaped.ts',
      completed: [],
      next: ['Review escaped.ts'],
      blockers: [],
      dependencies: [{ file_path: 'escaped.ts' }]
    }

    expect(findStaleTaskDependencies(progress, cwd)).toEqual(['escaped.ts (outside workspace)'])
    await expect(findStaleTaskDependenciesAsync(progress, cwd)).resolves.toEqual([
      'escaped.ts (outside workspace)'
    ])
  })

  it('user tracks a file larger than 1 MiB across restarts when checking currency, then persisted size and mtime detect drift', async () => {
    const cwd = await createTemporaryWorkspace('mico-task-progress-large-')
    const largePath = join(cwd, 'bundle.js')
    await writeFile(largePath, 'x'.repeat(1024 * 1024 + 32), 'utf8')

    const stamped = await snapshotTaskDependencies(
      {
        goal: 'Audit bundle.js',
        completed: [],
        next: ['Inspect bundle.js'],
        blockers: []
      },
      cwd
    )

    expect(stamped.dependencies).toEqual([
      expect.objectContaining({
        file_path: 'bundle.js',
        size: 1024 * 1024 + 32,
        mtimeMs: expect.any(Number)
      })
    ])
    expect(stamped.dependencies?.[0]?.sha256).toBeUndefined()

    // Simulate process restart via full JSON round-trip.
    const rehydrated: TaskProgress = JSON.parse(JSON.stringify(stamped))
    expect(findStaleTaskDependencies(rehydrated, cwd)).toEqual([
      'bundle.js (unhashed; exceeds 1 MiB)'
    ])
    await expect(findStaleTaskDependenciesAsync(rehydrated, cwd)).resolves.toEqual([
      'bundle.js (unhashed; exceeds 1 MiB)'
    ])

    await writeFile(largePath, 'y'.repeat(1024 * 1024 + 128), 'utf8')
    expect(findStaleTaskDependencies(rehydrated, cwd)).toEqual([
      'bundle.js (modified; size/mtime drift)'
    ])
    await expect(findStaleTaskDependenciesAsync(rehydrated, cwd)).resolves.toEqual([
      'bundle.js (modified; size/mtime drift)'
    ])
  })

  it('user binds symbol, gitHead, and memory dependencies when recording progress, then PlanFence v2 detects exact drift', async () => {
    const cwd = await createTemporaryWorkspace('mico-task-progress-v2-')
    await mkdir(join(cwd, '.git', 'refs', 'heads'), { recursive: true })
    await writeFile(join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await writeFile(
      join(cwd, '.git', 'refs', 'heads', 'main'),
      '1111111111111111111111111111111111111111\n',
      'utf8'
    )
    await writeFile(
      join(cwd, 'calc.ts'),
      [
        'export function targetFn(x: number): number {',
        '  return x + 1',
        '}',
        '',
        'export function otherFn(): number {',
        '  return 10',
        '}',
        ''
      ].join('\n'),
      'utf8'
    )

    let currentMemoryRev: number | null = 3
    const memory = {
      checkRevisions: async (
        deps: readonly { scope: 'user' | 'project'; key: string; revision: number }[]
      ) =>
        deps.map((dep) => ({
          scope: dep.scope,
          key: dep.key,
          expectedRevision: dep.revision,
          currentRevision: currentMemoryRev,
          stale: currentMemoryRev !== dep.revision
        }))
    }

    let stored: TaskProgress | null = null
    const [readTool, recordTool] = createTaskProgressTools(() => stored, { memory })
    const context = { cwd, toolCallId: 'tp-v2', signal: new AbortController().signal }

    const recorded = await recordTool.execute(
      {
        goal: 'Refactor targetFn safely',
        completed: ['Verified targetFn'],
        next: ['Add callers'],
        blockers: [],
        dependencies: [{ file_path: 'calc.ts', symbol: 'targetFn' }],
        memoryDependencies: [{ scope: 'project', key: 'calc-invariants', revision: 3 }]
      },
      context
    )
    stored = JSON.parse(recorded.output)
    expect(stored?.gitHead).toBe('1111111111111111111111111111111111111111')
    expect(stored?.dependencies?.[0]).toMatchObject({
      file_path: 'calc.ts',
      symbol: 'targetFn',
      snippetSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
    })

    // Unrelated edit elsewhere in calc.ts keeps targetFn fresh!
    await writeFile(
      join(cwd, 'calc.ts'),
      [
        'export function targetFn(x: number): number {',
        '  return x + 1',
        '}',
        '',
        'export function otherFn(): number {',
        '  return 999',
        '}',
        ''
      ].join('\n'),
      'utf8'
    )
    await expect(findStaleTaskDependenciesAsync(stored!, cwd)).resolves.toEqual([])
    await expect(checkTaskMemoryDependencies(stored!, memory)).resolves.toEqual([])

    // Mutate targetFn, advance git HEAD, and bump memory revision.
    await writeFile(
      join(cwd, 'calc.ts'),
      [
        'export function targetFn(x: number): number {',
        '  return x + 2',
        '}',
        '',
        'export function otherFn(): number {',
        '  return 999',
        '}',
        ''
      ].join('\n'),
      'utf8'
    )
    await writeFile(
      join(cwd, '.git', 'refs', 'heads', 'main'),
      '2222222222222222222222222222222222222222\n',
      'utf8'
    )
    currentMemoryRev = 4

    const staleRead = await readTool.execute({}, context)
    const parsed = JSON.parse(staleRead.output)
    expect(parsed.staleDependencies).toEqual([
      'calc.ts#targetFn (symbol modified)',
      'git HEAD moved (111111111111 -> 222222222222)'
    ])
    expect(parsed.staleMemoryDependencies).toEqual(['project/calc-invariants (memory rev 3 -> 4)'])
    expect(parsed.currencyWarning).toContain('memory records')

    // The action gate and handoff agree on symbol drift. A known edit exempts only that file.
    const gate = { cwd, activeProgress: stored, targetPaths: ['calc.ts'] }
    await expect(evaluatePlanFenceBeforeAction(gate)).resolves.toMatchObject({
      status: 'block_replan',
      staleDependencies: parsed.staleDependencies
    })
    const current = await snapshotTaskDependencies(stored!, cwd)
    await expect(
      evaluatePlanFenceBeforeAction({
        ...gate,
        knownSelfModifiedHashes: new Map([['calc.ts', current.dependencies![0].sha256!]])
      })
    ).resolves.toMatchObject({
      status: 'block_replan',
      staleDependencies: ['git HEAD moved (111111111111 -> 222222222222)']
    })
    await expect(
      evaluatePlanFenceBeforeAction({ ...gate, targetPaths: ['other.ts'] })
    ).resolves.toEqual({ status: 'clean' })

    // Deleted memory revision surfaces clearly.
    currentMemoryRev = null
    await expect(checkTaskMemoryDependencies(stored!, memory)).resolves.toEqual([
      'project/calc-invariants (memory missing or deleted; expected rev 3)'
    ])
    // Memory-only handoffs must protect targeted edits even without any matching files.
    await expect(
      evaluatePlanFenceBeforeAction({
        ...gate,
        activeProgress: { ...stored!, dependencies: [] },
        checkMemoryRevisions: memory.checkRevisions
      })
    ).resolves.toMatchObject({
      status: 'block_replan',
      staleDependencies: [],
      staleMemoryDependencies: [
        'project/calc-invariants (memory missing or deleted; expected rev 3)'
      ]
    })
  })

  it('user names missing files when saving a handoff, then only explicit dependencies require review', async () => {
    const cwd = await createTemporaryWorkspace('mico-task-progress-missing-')
    const handoff = await snapshotTaskDependencies(
      {
        goal: 'Create new.ts',
        completed: [],
        next: ['Inspect existing.ts'],
        blockers: [],
        dependencies: [{ file_path: './existing.ts' }, { file_path: 'module.ts#compute' }]
      },
      cwd
    )
    expect(handoff.dependencies).toEqual([
      { file_path: 'existing.ts' },
      { file_path: 'module.ts', symbol: 'compute' }
    ])
    await expect(findStaleTaskDependenciesAsync(handoff, cwd)).resolves.toEqual([
      'existing.ts (missing)',
      'module.ts (missing)'
    ])
  })

  it('user calls ReadTaskProgress when no handoff exists, fresh handoff exists, or files mutated, then output reflects currency accurately', async () => {
    const cwd = await createTemporaryWorkspace('mico-task-progress-read-')
    await writeFile(join(cwd, 'index.ts'), 'export const v = 1\n', 'utf8')

    let stored: TaskProgress | null = null
    const [readTool, recordTool] = createTaskProgressTools(() => stored)
    const context = { cwd, toolCallId: 'tp-1', signal: new AbortController().signal }

    // Before first handoff: returns literal "null".
    const emptyResult = await readTool.execute({}, context)
    expect(emptyResult.output).toBe('null')

    // Record handoff and verify fresh read matches raw progress JSON.
    const recorded = await recordTool.execute(
      {
        goal: 'Refactor index.ts',
        completed: ['Read index.ts'],
        next: ['Update exports in index.ts'],
        blockers: []
      },
      context
    )
    stored = JSON.parse(recorded.output)
    await expect(findStaleTaskDependenciesAsync(stored!, cwd)).resolves.toEqual([])
    const freshResult = await readTool.execute({}, context)
    expect(JSON.parse(freshResult.output)).toEqual(stored)

    // Mutate tracked file and verify async check and ReadTaskProgress report staleDependencies + warning.
    await writeFile(join(cwd, 'index.ts'), 'export const v = 2\n', 'utf8')
    await expect(findStaleTaskDependenciesAsync(stored!, cwd)).resolves.toEqual([
      'index.ts (modified)'
    ])
    const staleResult = await readTool.execute({}, context)
    const parsedStale = JSON.parse(staleResult.output)
    expect(parsedStale.staleDependencies).toEqual(['index.ts (modified)'])
    expect(parsedStale.currencyWarning).toContain('Derivation currency warning')
    expect(staleResult.details).toEqual({ staleDependencies: ['index.ts (modified)'] })
  })

  it('user evaluates PlanFence before actions when dependencies drift or self-edit, then scoping self-hashes and replan cap hold', async () => {
    const cwd = await createTemporaryWorkspace('mico-planfence-v3-')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src/a.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(cwd, 'src/b.ts'), 'export const b = 1\n', 'utf8')
    await writeFile(join(cwd, 'src/spec.md'), '# Spec v1\n', 'utf8')

    // Optional PlanFence v3 fields validate cleanly through TaskProgressSchema.
    const parsedV3 = TaskProgressSchema.parse({
      goal: 'Implement spec changes in src/a.ts and src/b.ts',
      completed: [],
      next: ['Edit src/a.ts', 'Edit src/b.ts'],
      blockers: [],
      dependencies: [
        { file_path: 'src/a.ts' },
        { file_path: 'src/b.ts' },
        { file_path: 'src/spec.md' }
      ],
      memoryDependencies: [{ scope: 'project', key: 'api-contract', revision: 2 }],
      planRevision: 1,
      replanCount: 0,
      protectedScope: ['src/protected.ts']
    })
    const stamped = await snapshotTaskDependencies(parsedV3, cwd)

    let currentMemRev = 2
    const checkMemoryRevisions = async (
      deps: readonly { scope: 'user' | 'project'; key: string; revision: number }[]
    ) =>
      deps.map((dep) => ({
        scope: dep.scope,
        key: dep.key,
        expectedRevision: dep.revision,
        currentRevision: currentMemRev,
        stale: currentMemRev !== dep.revision
      }))

    // Fresh plan returns clean.
    await expect(
      evaluatePlanFenceBeforeAction({
        cwd,
        activeProgress: stamped,
        targetPaths: ['src/a.ts'],
        replanCount: 0,
        checkMemoryRevisions
      })
    ).resolves.toEqual({ status: 'clean' })

    // External drift on src/a.ts does NOT block scoped edit to unrelated src/b.ts.
    await writeFile(join(cwd, 'src/a.ts'), 'export const a = 2\n', 'utf8')
    await expect(
      evaluatePlanFenceBeforeAction({
        cwd,
        activeProgress: stamped,
        targetPaths: ['src/b.ts'],
        replanCount: 0,
        checkMemoryRevisions
      })
    ).resolves.toEqual({ status: 'clean' })

    // Scoped edit to src/a.ts with replanCount === 0 blocks for single replan refresh.
    const firstBlock = await evaluatePlanFenceBeforeAction({
      cwd,
      activeProgress: stamped,
      targetPaths: ['src/a.ts'],
      replanCount: 0,
      checkMemoryRevisions
    })
    expect(firstBlock).toMatchObject({
      status: 'block_replan',
      staleDependencies: ['src/a.ts (modified)'],
      staleMemoryDependencies: []
    })

    // Agent's own sequential edit recorded in knownSelfModifiedHashes passes cleanly.
    const selfEditedHash = createHash('sha256').update('export const a = 2\n').digest('hex')
    await expect(
      evaluatePlanFenceBeforeAction({
        cwd,
        activeProgress: stamped,
        targetPaths: ['src/a.ts'],
        replanCount: 0,
        checkMemoryRevisions,
        knownSelfModifiedHashes: new Map([['src/a.ts', selfEditedHash]])
      })
    ).resolves.toEqual({ status: 'clean' })

    // Global action (empty targetPaths like Bash) checks all active dependencies.
    const globalBlock = await evaluatePlanFenceBeforeAction({
      cwd,
      activeProgress: stamped,
      targetPaths: [],
      replanCount: 0,
      checkMemoryRevisions
    })
    expect(globalBlock).toMatchObject({
      status: 'block_replan',
      staleDependencies: ['src/a.ts (modified)']
    })

    // Protected scope target pulls in full derivation dependencies (e.g. src/spec.md).
    await writeFile(join(cwd, 'src/spec.md'), '# Spec v2\n', 'utf8')
    const protectedBlock = await evaluatePlanFenceBeforeAction({
      cwd,
      activeProgress: stamped,
      targetPaths: ['src/protected.ts'],
      replanCount: 0,
      checkMemoryRevisions
    })
    expect(protectedBlock).toMatchObject({
      status: 'block_replan',
      staleDependencies: expect.arrayContaining(['src/spec.md (modified)'])
    })

    // Second drift after replanCount >= 1 escalates via ask_escalate (1-replan cap).
    currentMemRev = 3
    const escalated = await evaluatePlanFenceBeforeAction({
      cwd,
      activeProgress: stamped,
      targetPaths: ['src/a.ts'],
      replanCount: 1,
      checkMemoryRevisions
    })
    expect(escalated).toMatchObject({
      status: 'ask_escalate',
      staleDependencies: ['src/a.ts (modified)'],
      staleMemoryDependencies: ['project/api-contract (memory rev 2 -> 3)']
    })
  })
})
