import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  isPathStrictlyInside,
  isPathWithinOrEqual,
  resolveContainedPath,
  toPosixRelative
} from './index'

describe('workspace paths', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'mico-paths-'))
    tempDirs.push(dir)
    return dir
  }

  it('user checks containment when paths traverse with slashes or backslashes, then outside paths are rejected', () => {
    const root = '/workspace/root'
    expect(isPathWithinOrEqual(root, root)).toBe(true)
    expect(isPathWithinOrEqual(root, `${root}/src/file.ts`)).toBe(true)
    expect(isPathWithinOrEqual(root, `${root}/..dotfile`)).toBe(true)
    expect(isPathWithinOrEqual(root, '/workspace')).toBe(false)
    expect(isPathWithinOrEqual(root, '/workspace/other')).toBe(false)
    expect(isPathWithinOrEqual(root, `${root}/..\\outside.txt`)).toBe(false)

    expect(isPathStrictlyInside(root, root)).toBe(false)
    expect(isPathStrictlyInside(root, `${root}/src/file.ts`)).toBe(true)
    expect(isPathStrictlyInside(root, '/workspace')).toBe(false)
    expect(isPathStrictlyInside(root, '/workspace/other')).toBe(false)
    expect(isPathStrictlyInside(root, `${root}/..\\outside.txt`)).toBe(false)

    expect(toPosixRelative(root, `${root}/src/file.ts`)).toBe('src/file.ts')
  })

  it('user resolves workspace paths when drive prefixes, root equality, or dangling symlinks appear, then escapes are rejected', async () => {
    const parent = await createTempDir()
    const root = join(parent, 'workspace')
    const outside = join(parent, 'outside')
    await mkdir(join(root, 'nested'), { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(root, 'nested', 'ok.ts'), 'export const ok = true\n')
    await symlink(join(outside, 'missing-dir'), join(root, 'dangling-dir'))
    await symlink(join(outside, 'missing.txt'), join(root, 'dangling-file.txt'))

    const realRoot = await realpath(root)
    const ok = await resolveContainedPath(root, 'nested/ok.ts')
    expect(ok).toEqual({
      realRoot,
      targetPath: join(realRoot, 'nested', 'ok.ts'),
      relativePath: 'nested/ok.ts',
      exists: true
    })

    const missingAllowed = await resolveContainedPath(root, 'nested/deleted.ts', {
      allowMissing: true
    })
    expect(missingAllowed).toEqual({
      realRoot,
      targetPath: join(realRoot, 'nested', 'deleted.ts'),
      relativePath: 'nested/deleted.ts',
      exists: false
    })

    await expect(resolveContainedPath(join(root, 'nested', 'ok.ts'), 'child')).rejects.toThrow(
      'Workspace root must be a directory.'
    )
    await expect(resolveContainedPath(root, '')).rejects.toThrow('Invalid workspace relative path.')
    await expect(resolveContainedPath(root, 'a\0b')).rejects.toThrow(
      'Invalid workspace relative path.'
    )
    await expect(resolveContainedPath(root, '/abs.ts')).rejects.toThrow(
      'Workspace path must be relative.'
    )
    await expect(resolveContainedPath(root, '\\abs.ts')).rejects.toThrow(
      'Workspace path must be relative.'
    )
    await expect(resolveContainedPath(root, 'C:\\secret.txt')).rejects.toThrow(
      'Workspace path must be relative.'
    )
    await expect(resolveContainedPath(root, 'D:secret.txt')).rejects.toThrow(
      'Workspace path must be relative.'
    )
    await expect(resolveContainedPath(root, '.')).rejects.toThrow('Path escapes workspace root.')
    await expect(resolveContainedPath(root, 'nested\\..\\..\\outside')).rejects.toThrow(
      'Path escapes workspace root.'
    )
    await expect(
      resolveContainedPath(root, 'dangling-file.txt', { allowMissing: true })
    ).rejects.toThrow('Path escapes workspace root.')
    await expect(
      resolveContainedPath(root, 'dangling-dir/sub/file.txt', { allowMissing: true })
    ).rejects.toThrow('Path escapes workspace root.')
  })
})
