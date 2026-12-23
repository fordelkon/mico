import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import {
  FileLeaseConflictError,
  FileLeaseRegistry,
  createFileLeaseInterceptor,
  normalizeWorkspaceRelativePath
} from './file-leases'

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
    expect(registry.listActiveWorkers()).toEqual(['worker-1', 'worker-2', 'worker-3'])
  })

  it('user requests overlapping leases when another worker already owns a path or prefix, then acquisition fails closed with conflict details', () => {
    const registry = new FileLeaseRegistry()
    registry.acquire('worker-1', ['src/workspace', 'packages/a/*.ts'])

    expect(() => registry.acquire('worker-2', ['src/workspace/file-leases.ts'])).toThrow(
      FileLeaseConflictError
    )

    const parentConflict = registry.tryAcquire('worker-2', ['src'])
    expect(parentConflict.acquired).toBe(false)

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
})
