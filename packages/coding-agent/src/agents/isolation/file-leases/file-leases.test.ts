import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'
import {
  createFileLeaseInterceptor,
  FileLeaseConflictError,
  FileLeaseRegistry,
  isGitMetadataPath,
  normalizeWorkspaceRelativePath
} from './index'

afterEach(removeTemporaryPaths)

describe('FileLeaseRegistry and fail-closed file lease interceptor', () => {
  it('user acquires disjoint file, directory, and glob leases when distinct workers coordinate, then each worker mutates only its own paths', () => {
    const registry = new FileLeaseRegistry()

    const w1Leases = registry.acquire('worker-1', ['src/alpha/', 'docs/plan.md'])
    const w2Leases = registry.acquire('worker-2', ['src/beta/**/*.ts', 'tests/*.test.ts'])
    const w3Leases = registry.acquire('worker-3', ['src/beta/**/*.md'])

    expect(w1Leases).toEqual(['src/alpha', 'docs/plan.md'])
    expect(w2Leases).toEqual(['src/beta/**/*.ts', 'tests/*.test.ts'])
    expect(w3Leases).toEqual(['src/beta/**/*.md'])

    expect(registry.canMutate('worker-1', 'src/alpha/index.ts')).toBe(true)
    expect(registry.canMutate('worker-1', 'src/alpha')).toBe(true)
    expect(registry.canMutate('worker-1', 'src/alphabet/index.ts')).toBe(false)
    expect(registry.canMutate('worker-1', 'src/beta/file.ts')).toBe(false)
    expect(registry.canMutate('worker-2', 'src/beta/nested/core.ts')).toBe(true)
    expect(registry.canMutate('worker-2', 'src/beta/nested/README.md')).toBe(false)
    expect(registry.canMutate('worker-3', 'src/beta/nested/README.md')).toBe(true)
    expect(registry.ownerOf('docs/plan.md')).toBe('worker-1')
    expect(registry.listActiveRunIds()).toEqual(['worker-1', 'worker-2', 'worker-3'])
  })

  it('user requests overlapping leases when another worker already owns a path or prefix, then acquisition fails closed with conflict details', () => {
    const registry = new FileLeaseRegistry()
    registry.acquire('worker-1', ['src/workspace', 'packages/a/*.ts'])

    expect(() => registry.acquire('worker-2', ['src/workspace/file-leases.ts'])).toThrow(
      FileLeaseConflictError
    )

    const parentConflict = registry.tryAcquire('worker-2', ['src'])
    expect(parentConflict).toMatchObject({
      acquired: false,
      conflicts: [
        { requestedPath: 'src', conflictingPath: 'src/workspace', ownerRunId: 'worker-1' }
      ]
    })

    const globConflict = registry.tryAcquire('worker-2', ['packages/a/index.ts'])
    expect(globConflict.acquired).toBe(false)

    const rootConflict = registry.tryAcquire('worker-2', ['.'])
    expect(rootConflict.acquired).toBe(false)

    // Worker-2 never acquired partial leases on failure.
    expect(registry.getLeases('worker-2')).toEqual([])

    // Releasing worker-1 frees the paths cleanly.
    expect(registry.release('worker-1')).toBe(true)
    expect(registry.tryAcquire('worker-2', ['src/workspace/file-leases.ts']).acquired).toBe(true)
  })

  it('user passes escaping or malformed lease paths when normalizing, then normalization rejects fail-closed', () => {
    expect(() => normalizeWorkspaceRelativePath('../secret.txt')).toThrow(/escape/)
    expect(() => normalizeWorkspaceRelativePath('/etc/passwd')).toThrow(/workspace-relative/)
    expect(() => normalizeWorkspaceRelativePath('a\0b.ts')).toThrow(/NUL/)
    expect(() => normalizeWorkspaceRelativePath('   ')).toThrow(/non-empty/)
    expect(normalizeWorkspaceRelativePath('./src\\nested//file.ts/')).toBe('src/nested/file.ts')
  })

  it('user invokes file tools when file lease interceptor is active, then reads succeed while out-of-lease and symlink writes block fail-closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-file-lease-guard-')
    await mkdir(join(cwd, 'owned'), { recursive: true })
    await mkdir(join(cwd, 'other'), { recursive: true })
    await writeFile(join(cwd, 'owned', 'ok.ts'), 'export const a = 1\n')
    await writeFile(join(cwd, 'other', 'locked.ts'), 'export const b = 2\n')
    await symlink(join(cwd, 'other', 'locked.ts'), join(cwd, 'owned', 'escape-link.ts'))

    const registry = new FileLeaseRegistry()
    registry.acquire('worker-1', ['owned/**'])
    const interceptor = createFileLeaseInterceptor(registry, 'worker-1', cwd)
    const signal = new AbortController().signal

    // Reads outside leased paths remain allowed.
    const readDecision = await interceptor.beforeToolCall?.({
      toolCallId: 'c1',
      toolName: 'Read',
      input: { file_path: 'other/locked.ts' },
      cwd,
      signal
    })
    expect(readDecision).toEqual({ action: 'allow' })

    // Write inside leased path is allowed.
    const writeAllowed = await interceptor.beforeToolCall?.({
      toolCallId: 'c2',
      toolName: 'Write',
      input: { file_path: 'owned/new-file.ts', content: 'ok' },
      cwd,
      signal
    })
    expect(writeAllowed).toEqual({ action: 'allow' })

    // Edit outside leased path is blocked.
    const editBlocked = await interceptor.beforeToolCall?.({
      toolCallId: 'c3',
      toolName: 'Edit',
      input: { file_path: 'other/locked.ts', old_string: '2', new_string: '3' },
      cwd,
      signal
    })
    expect(editBlocked).toMatchObject({ action: 'block' })

    // Symlink inside leased directory pointing into unleased directory is blocked via canonical check.
    const symlinkBlocked = await interceptor.beforeToolCall?.({
      toolCallId: 'c4',
      toolName: 'Write',
      input: { file_path: 'owned/escape-link.ts', content: 'sneaky' },
      cwd,
      signal
    })
    expect(symlinkBlocked).toMatchObject({ action: 'block' })

    // Missing file_path fails closed.
    const invalidInput = await interceptor.beforeToolCall?.({
      toolCallId: 'c5',
      toolName: 'Write',
      input: { content: 'no path' },
      cwd,
      signal
    })
    expect(invalidInput).toMatchObject({ action: 'block' })
  })

  it('user targets git metadata paths when acquiring leases or invoking file tools, then leases and mutations fail closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-file-lease-git-')
    await mkdir(join(cwd, 'owned'), { recursive: true })
    await writeFile(join(cwd, '.git'), 'gitdir: /tmp/main/.git/worktrees/w1\n')
    await writeFile(join(cwd, '.gitconfig'), '[core]\n')
    await symlink(join(cwd, '.git'), join(cwd, 'owned', 'dotgit-link'))

    const registry = new FileLeaseRegistry()

    // Explicit leases targeting `.git` or `.gitconfig` (including case/ADS variants) fail closed.
    for (const deniedLease of [
      '.git',
      '.git/**',
      '.git/hooks/**',
      '.git/config',
      '.GIT',
      '.gitconfig'
    ]) {
      const attempt = registry.tryAcquire('worker-git', [deniedLease])
      expect(attempt.acquired).toBe(false)
    }

    // Even with a broad whole-workspace lease, `.git` and `.gitconfig` mutations stay blocked.
    registry.acquire('worker-1', ['.'])
    expect(isGitMetadataPath('.git')).toBe(true)
    expect(isGitMetadataPath('.GIT/hooks/pre-commit')).toBe(true)
    expect(isGitMetadataPath('.git:$DATA')).toBe(true)
    expect(isGitMetadataPath('.gitconfig')).toBe(true)
    expect(isGitMetadataPath('src/git-helper.ts')).toBe(false)

    expect(registry.canMutate('worker-1', '.git')).toBe(false)
    expect(registry.canMutate('worker-1', '.git/hooks/pre-commit')).toBe(false)
    expect(registry.canMutate('worker-1', '.git/config')).toBe(false)
    expect(registry.canMutate('worker-1', '.gitconfig')).toBe(false)
    expect(registry.canMutate('worker-1', 'owned/app.ts')).toBe(true)

    const interceptor = createFileLeaseInterceptor(registry, 'worker-1', cwd)
    const signal = new AbortController().signal

    const writeDotGit = await interceptor.beforeToolCall?.({
      toolCallId: 'g1',
      toolName: 'Write',
      input: { file_path: '.git', content: 'gitdir: /tmp/evil\n' },
      cwd,
      signal
    })
    expect(writeDotGit).toMatchObject({ action: 'block' })

    const editDotGit = await interceptor.beforeToolCall?.({
      toolCallId: 'g2',
      toolName: 'Edit',
      input: { file_path: '.git', old_string: 'w1', new_string: 'evil' },
      cwd,
      signal
    })
    expect(editDotGit).toMatchObject({ action: 'block' })

    const writeGitConfig = await interceptor.beforeToolCall?.({
      toolCallId: 'g3',
      toolName: 'Write',
      input: { file_path: '.gitconfig', content: '[core]\n  hooksPath = /tmp/evil\n' },
      cwd,
      signal
    })
    expect(writeGitConfig).toMatchObject({ action: 'block' })

    const writeSymlinkToDotGit = await interceptor.beforeToolCall?.({
      toolCallId: 'g4',
      toolName: 'Write',
      input: { file_path: 'owned/dotgit-link', content: 'gitdir: /tmp/evil\n' },
      cwd,
      signal
    })
    expect(writeSymlinkToDotGit).toMatchObject({ action: 'block' })

    const writeAllowed = await interceptor.beforeToolCall?.({
      toolCallId: 'g5',
      toolName: 'Write',
      input: { file_path: 'owned/safe.ts', content: 'export const ok = true\n' },
      cwd,
      signal
    })
    expect(writeAllowed).toEqual({ action: 'allow' })

    const readDotGit = await interceptor.beforeToolCall?.({
      toolCallId: 'g6',
      toolName: 'Read',
      input: { file_path: '.git' },
      cwd,
      signal
    })
    expect(readDotGit).toEqual({ action: 'allow' })
  })
})
