import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  createTaskProgressTools,
  findStaleTaskDependencies,
  findStaleTaskDependenciesAsync,
  snapshotTaskDependencies,
  type TaskProgress
} from './task-progress-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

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

  it('user tracks a file larger than 1 MiB when checking currency, then unhashed and drift states are reported instead of silently fresh', async () => {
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

    expect(stamped.dependencies).toEqual([{ file_path: 'bundle.js' }])
    expect(findStaleTaskDependencies(stamped, cwd)).toEqual(['bundle.js (unhashed; exceeds 1 MiB)'])
    await expect(findStaleTaskDependenciesAsync(stamped, cwd)).resolves.toEqual([
      'bundle.js (unhashed; exceeds 1 MiB)'
    ])

    await writeFile(largePath, 'y'.repeat(1024 * 1024 + 128), 'utf8')
    expect(findStaleTaskDependencies(stamped, cwd)).toEqual([
      'bundle.js (modified; size/mtime drift)'
    ])
    await expect(findStaleTaskDependenciesAsync(stamped, cwd)).resolves.toEqual([
      'bundle.js (modified; size/mtime drift)'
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
    expect(findStaleTaskDependencies(stored!, cwd)).toEqual([])
    const freshResult = await readTool.execute({}, context)
    expect(JSON.parse(freshResult.output)).toEqual(stored)

    // Mutate tracked file and verify sync and async checks report staleDependencies + warning.
    await writeFile(join(cwd, 'index.ts'), 'export const v = 2\n', 'utf8')
    expect(findStaleTaskDependencies(stored!, cwd)).toEqual(['index.ts (modified)'])
    const staleResult = await readTool.execute({}, context)
    const parsedStale = JSON.parse(staleResult.output)
    expect(parsedStale.staleDependencies).toEqual(['index.ts (modified)'])
    expect(parsedStale.currencyWarning).toContain('Derivation currency warning')
    expect(staleResult.details).toEqual({ staleDependencies: ['index.ts (modified)'] })
  })
})
