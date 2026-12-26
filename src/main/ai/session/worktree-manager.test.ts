import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

import { WorktreeManager } from './worktree-manager'

const execFileAsync = promisify(execFile)
const tempPaths: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempPaths.push(dir)
  return dir
}

async function initGitRepo(cwd: string): Promise<void> {
  await execFileAsync('git', ['init'], { cwd })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd })
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd })
  await writeFile(join(cwd, 'app.ts'), 'export const value = 1\n', 'utf8')
  await execFileAsync('git', ['add', 'app.ts'], { cwd })
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd })
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

describe('WorktreeManager', () => {
  afterEach(async () => {
    while (tempPaths.length > 0) {
      const target = tempPaths.pop()
      if (target) await rm(target, { recursive: true, force: true })
    }
  })

  it('user requests workspace isolation via symlinked cwd when sharing a project, then manager caches one pool and lease registry', async () => {
    const workspaceDir = await createTempDir('mico-wt-mgr-ws-')
    const linkParent = await createTempDir('mico-wt-mgr-link-')
    const poolRootDir = await createTempDir('mico-wt-mgr-pool-')
    const symlinkPath = join(linkParent, 'linked-workspace')
    await symlink(workspaceDir, symlinkPath)

    const manager = new WorktreeManager({ poolRootDir })
    const direct = manager.forWorkspace(workspaceDir)
    const viaSymlink = manager.forWorkspace(symlinkPath)

    expect(viaSymlink).toBe(direct)
    expect(viaSymlink.worktreePool).toBe(direct.worktreePool)
    expect(viaSymlink.fileLeases).toBe(direct.fileLeases)

    await manager.cleanupAll()
  })

  it('user inspects worktree diff when worker writes a secret token, then diff redacts credentials without mutating main workspace', async () => {
    const workspaceDir = await createTempDir('mico-wt-mgr-diff-')
    const poolRootDir = await createTempDir('mico-wt-mgr-pool-')
    await initGitRepo(workspaceDir)

    const manager = new WorktreeManager({ poolRootDir })
    try {
      const { worktreePool } = manager.forWorkspace(workspaceDir)
      const lease = await worktreePool.acquire('worker-secret', {
        keepAliveOnComplete: true,
        ownedPaths: ['app.ts']
      })

      const fakeSecret = `sk-ant-api03-${'A'.repeat(40)}`
      await writeFile(
        join(lease.worktreePath, 'app.ts'),
        `export const value = 2\nexport const token = '${fakeSecret}'\n`,
        'utf8'
      )

      const diff = await manager.diff(workspaceDir, 'worker-secret', 'app.ts')
      expect(diff.files).toHaveLength(1)
      expect(diff.files[0]).toMatchObject({ path: 'app.ts', status: 'modified' })
      expect(diff.diffText).not.toContain(fakeSecret)
      expect(diff.diffText).toContain('REDACTED')
      expect(await readFile(join(workspaceDir, 'app.ts'), 'utf8')).toBe('export const value = 1\n')
    } finally {
      await manager.cleanupAll()
    }
  })

  it('user merges and discards isolated worktrees when reviewing worker changes, then merge commits and discard preserves main', async () => {
    const workspaceDir = await createTempDir('mico-wt-mgr-merge-')
    const poolRootDir = await createTempDir('mico-wt-mgr-pool-')
    await initGitRepo(workspaceDir)

    const manager = new WorktreeManager({ poolRootDir })
    try {
      const { worktreePool, fileLeases } = manager.forWorkspace(workspaceDir)

      fileLeases.acquire('worker-merge', ['app.ts'])
      const mergeLease = await worktreePool.acquire('worker-merge', {
        keepAliveOnComplete: true,
        ownedPaths: ['app.ts']
      })
      await writeFile(join(mergeLease.worktreePath, 'app.ts'), 'export const value = 42\n', 'utf8')

      const mergeResult = await manager.merge(workspaceDir, 'worker-merge', {
        ownedPaths: ['app.ts']
      })
      expect(mergeResult.committed).toBe(true)
      expect(mergeResult.appliedFiles).toEqual(['app.ts'])
      expect(await readFile(join(workspaceDir, 'app.ts'), 'utf8')).toBe('export const value = 42\n')
      expect(fileLeases.getLeases('worker-merge')).toEqual([])
      expect(await pathExists(mergeLease.worktreeRoot)).toBe(false)

      fileLeases.acquire('worker-discard', ['draft.ts'])
      const discardLease = await worktreePool.acquire('worker-discard', {
        keepAliveOnComplete: true,
        ownedPaths: ['draft.ts']
      })
      await writeFile(
        join(discardLease.worktreePath, 'draft.ts'),
        'export const unused = true\n',
        'utf8'
      )

      await expect(manager.discard(workspaceDir, 'worker-discard')).resolves.toBe(true)
      expect(await pathExists(join(workspaceDir, 'draft.ts'))).toBe(false)
      expect(await pathExists(discardLease.worktreeRoot)).toBe(false)
      expect(fileLeases.getLeases('worker-discard')).toEqual([])
    } finally {
      await manager.cleanupAll()
    }
  })

  it('user prunes stale worktrees and shuts down manager when pools are active, then stale and active worktrees clean up', async () => {
    const workspaceDir = await createTempDir('mico-wt-mgr-prune-')
    const poolRootDir = await createTempDir('mico-wt-mgr-pool-')
    await initGitRepo(workspaceDir)

    let clock = 10_000
    const manager = new WorktreeManager({
      poolRootDir,
      staleWorktreeMaxAgeMs: 1_000,
      now: () => clock
    })
    try {
      const { worktreePool, fileLeases } = manager.forWorkspace(workspaceDir)
      const oldLease = await worktreePool.acquire('worker-old', { keepAliveOnComplete: true })
      clock = 12_000
      fileLeases.acquire('worker-fresh', ['app.ts'])
      const freshLease = await worktreePool.acquire('worker-fresh', { keepAliveOnComplete: true })

      await manager.pruneStaleForWorkspace(workspaceDir)
      expect(await pathExists(oldLease.worktreeRoot)).toBe(false)
      expect(await pathExists(freshLease.worktreeRoot)).toBe(true)

      await manager.cleanupAll()
      expect(await pathExists(freshLease.worktreeRoot)).toBe(false)
      expect(fileLeases.listActiveWorkers()).toEqual([])
    } finally {
      await manager.cleanupAll()
    }
  })
})
