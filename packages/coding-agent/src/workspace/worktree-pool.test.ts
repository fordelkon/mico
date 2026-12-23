import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import { buildHardenedGitEnv, runGit } from './snapshot'
import {
  WorktreePool,
  createBulkheadGuardInterceptor,
  detectBulkheadBashHazard
} from './worktree-pool'

afterEach(removeTemporaryPaths)

async function initGitRepo(cwd: string): Promise<void> {
  const env = buildHardenedGitEnv()
  await runGit('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet'], { cwd, env })
  await runGit('git', ['config', 'user.email', 'test@mico.local'], { cwd, env })
  await runGit('git', ['config', 'user.name', 'Mico Test'], { cwd, env })
  await writeFile(join(cwd, 'tracked.ts'), 'export const value = 1\n')
  await writeFile(join(cwd, 'to-delete.ts'), 'export const gone = true\n')
  await runGit('git', ['add', 'tracked.ts', 'to-delete.ts'], { cwd, env })
  await runGit('git', ['commit', '-m', 'init', '--quiet'], { cwd, env })
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

describe('WorktreePool isolated writable sandboxes and bulkhead guard', () => {
  it('user acquires a git worktree when main has dirty edits and untracked files, then worktree syncs cleanly and isolates writes', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-git-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-git-pool-')
    await initGitRepo(mainCwd)

    // Create dirty tracked edit, untracked file, and tracked deletion in mainCwd.
    await writeFile(join(mainCwd, 'tracked.ts'), 'export const value = 2 // dirty\n')
    await mkdir(join(mainCwd, 'src'), { recursive: true })
    await writeFile(join(mainCwd, 'src', 'untracked.ts'), 'export const fresh = 42\n')
    await rm(join(mainCwd, 'to-delete.ts'))

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-git-1')

    expect(lease.backend).toBe('git-worktree')
    expect(lease.headSha).toMatch(/^[a-f0-9]{40}$/)
    expect(await readFile(join(lease.worktreePath, 'tracked.ts'), 'utf8')).toBe(
      'export const value = 2 // dirty\n'
    )
    expect(await readFile(join(lease.worktreePath, 'src', 'untracked.ts'), 'utf8')).toBe(
      'export const fresh = 42\n'
    )
    expect(await pathExists(join(lease.worktreePath, 'to-delete.ts'))).toBe(false)
    expect(lease.baseFileHashes.has('tracked.ts')).toBe(true)
    expect(lease.baseFileHashes.has('src/untracked.ts')).toBe(true)

    // Mutating worktree never alters mainCwd.
    await writeFile(join(lease.worktreePath, 'tracked.ts'), 'export const value = 99\n')
    expect(await readFile(join(mainCwd, 'tracked.ts'), 'utf8')).toBe(
      'export const value = 2 // dirty\n'
    )

    // Duplicate active workerId is rejected.
    await expect(pool.acquire('worker-git-1')).rejects.toThrow(/already holds an active worktree/)

    // Cleanup removes worktree directory and unregisters from pool.
    expect(await pool.cleanup('worker-git-1')).toBe(true)
    expect(await pathExists(lease.worktreeRoot)).toBe(false)
    expect(pool.listActive()).toEqual([])
  })

  it('user acquires a worktree when workspace is not a git repository, then pool falls back to isolated copy and cleans up cleanly', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-nongit-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-nongit-pool-')
    await writeFile(join(mainCwd, 'app.ts'), 'export const plain = true\n')

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-copy-1')

    expect(lease.backend).toBe('copy')
    expect(lease.headSha).toBeNull()
    expect(await readFile(join(lease.worktreePath, 'app.ts'), 'utf8')).toBe(
      'export const plain = true\n'
    )

    await writeFile(join(lease.worktreePath, 'app.ts'), 'export const plain = false\n')
    expect(await readFile(join(mainCwd, 'app.ts'), 'utf8')).toBe('export const plain = true\n')

    expect(await pool.cleanupAll()).toBe(1)
    expect(await pathExists(lease.worktreeRoot)).toBe(false)
  })

  it('user runs stale worktree janitor when orphaned and fresh worktrees coexist, then janitor prunes only expired worktrees', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-janitor-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-janitor-pool-')
    await initGitRepo(mainCwd)

    let clock = 1_000
    const firstPool = new WorktreePool({ mainCwd, poolRootDir, now: () => clock })
    const oldLease = await firstPool.acquire('orphan-worker')

    clock = 5_000
    const freshLease = await firstPool.acquire('fresh-worker')

    // Simulate process restart with a brand-new WorktreePool over the same poolRootDir.
    clock = 7_000
    const recoveredPool = new WorktreePool({ mainCwd, poolRootDir, now: () => clock })
    const report = await recoveredPool.pruneStaleWorktrees(4_000)

    expect(report.prunedCount).toBe(1)
    expect(report.prunedPaths).toEqual([oldLease.worktreeRoot])
    expect(report.errors).toEqual([])
    expect(await pathExists(oldLease.worktreeRoot)).toBe(false)
    expect(await pathExists(freshLease.worktreeRoot)).toBe(true)

    // Clean up remaining fresh worktree after advancing clock.
    clock = 20_000
    const finalReport = await recoveredPool.pruneStaleWorktrees(4_000)
    expect(finalReport.prunedCount).toBe(1)
    expect(await pathExists(freshLease.worktreeRoot)).toBe(false)
  })

  it('user runs Bash commands when bulkhead guard is active, then cross-worktree hazards block with safe alternatives and scoped commands pass', async () => {
    const guard = createBulkheadGuardInterceptor()
    const signal = new AbortController().signal

    const blockedCommands = [
      'pkill -f vitest',
      'killall node',
      'kill -9 -1',
      'git add -A',
      'git add --all',
      'git add .',
      'git -C . add .',
      'npm test && git add -A',
      'sh -c "pkill node"',
      'git worktree remove /tmp/other'
    ]
    for (const command of blockedCommands) {
      const decision = await guard.beforeToolCall?.({
        toolCallId: 'bash-block',
        toolName: 'Bash',
        input: { command },
        cwd: '/workspace',
        signal
      })
      expect(decision).toMatchObject({ action: 'block' })
      expect(detectBulkheadBashHazard(command)).toContain('Safe alternative:')
    }

    const allowedCommands = [
      'git status',
      'git add src/workspace/worktree-pool.ts',
      'kill 12345',
      'echo "never run pkill or git add -A"',
      'pnpm exec vitest run src/foo.test.ts'
    ]
    for (const command of allowedCommands) {
      const decision = await guard.beforeToolCall?.({
        toolCallId: 'bash-ok',
        toolName: 'Bash',
        input: { command },
        cwd: '/workspace',
        signal
      })
      expect(decision).toEqual({ action: 'allow' })
    }
  })
})
