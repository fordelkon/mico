import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'
import { buildHardenedGitEnv, runGit } from '../../../workspace/snapshot'
import { afterEach, describe, expect, it } from 'vitest'
import { FileLeaseRegistry } from '../file-leases'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'
import {
  assertWritableWorkerSandboxSupported,
  computeWorkspaceTreeHash,
  createBulkheadGuardInterceptor,
  createWorktreeWorkerBashOperations,
  detectBulkheadBashHazard,
  inspectWorktreeDiff,
  matchesWorktreeInclude,
  parseWorktreeIncludeLines,
  resolveWorktreeProtectedPaths,
  WorktreePool
} from './index'

afterEach(removeTemporaryPaths)

async function initGitRepo(cwd: string): Promise<void> {
  const env = buildHardenedGitEnv()
  await runGit('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet'], { cwd, env })
  await runGit('git', ['config', 'user.email', 'test@mico.local'], { cwd, env })
  await runGit('git', ['config', 'user.name', 'Mico Test'], { cwd, env })
  await writeFile(join(cwd, '.gitignore'), 'local-cache/\n*.local.json\n.env\nsecret-dir/\n')
  await writeFile(join(cwd, 'tracked.ts'), 'export const value = 1\n')
  await writeFile(join(cwd, 'to-delete.ts'), 'export const gone = true\n')
  await runGit('git', ['add', '.gitignore', 'tracked.ts', 'to-delete.ts'], { cwd, env })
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

describe('WorktreePool, .worktreeinclude, diff, bulkhead guard, and worker sandbox', () => {
  it('user parses .worktreeinclude rules when comments, anchors, directories, and negations are present, then matching follows last-rule-wins', () => {
    const rules = parseWorktreeIncludeLines(
      [
        '# comment',
        'local-cache/**',
        '!local-cache/skip.json',
        '*.local.json',
        '/root-only.txt',
        '../escape.txt',
        'data/'
      ].join('\n')
    )

    expect(matchesWorktreeInclude('local-cache/fixtures.json', rules)).toBe(true)
    expect(matchesWorktreeInclude('local-cache/skip.json', rules)).toBe(false)
    expect(matchesWorktreeInclude('nested/dev.local.json', rules)).toBe(true)
    expect(matchesWorktreeInclude('root-only.txt', rules)).toBe(true)
    expect(matchesWorktreeInclude('sub/root-only.txt', rules)).toBe(false)
    expect(matchesWorktreeInclude('data/seed.json', rules)).toBe(true)
    expect(matchesWorktreeInclude('../escape.txt', rules)).toBe(false)
  })

  it('user configures .worktreeinclude when acquiring a git worktree, then safe gitignored files copy while Tier-0 and escapes block', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-wt-inc-main-')
    const outsideDir = await createTemporaryWorkspace('mico-ps-wt-inc-outside-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-wt-inc-pool-')
    await initGitRepo(mainCwd)

    await mkdir(join(mainCwd, 'local-cache'), { recursive: true })
    await writeFile(join(mainCwd, 'local-cache', 'fixtures.json'), '{"ok":true}\n')
    await writeFile(join(mainCwd, 'local-cache', 'skip.json'), '{"skip":true}\n')
    await writeFile(join(mainCwd, 'dev.local.json'), '{"mode":"dev"}\n')
    await writeFile(join(mainCwd, '.env'), 'SECRET_KEY=topsecret\n')
    await mkdir(join(mainCwd, 'secret-dir'), { recursive: true })
    await writeFile(join(mainCwd, 'secret-dir', 'private.txt'), 'classified\n')

    const outsideSecret = join(outsideDir, 'outside.txt')
    await writeFile(outsideSecret, 'outside-secret\n')
    await symlink(outsideSecret, join(mainCwd, 'local-cache', 'escape.local.json'))

    await writeFile(
      join(mainCwd, '.worktreeinclude'),
      [
        'local-cache/**',
        '!local-cache/skip.json',
        '*.local.json',
        '.env',
        '.git/HEAD',
        '../outside.txt',
        'secret-dir/**'
      ].join('\n')
    )

    const pool = new WorktreePool({
      mainCwd,
      poolRootDir,
      deniedReadPaths: ['secret-dir']
    })
    try {
      const lease = await pool.acquire('worker-include')
      expect(await readFile(join(lease.worktreePath, 'local-cache', 'fixtures.json'), 'utf8')).toBe(
        '{"ok":true}\n'
      )
      expect(await readFile(join(lease.worktreePath, 'dev.local.json'), 'utf8')).toBe(
        '{"mode":"dev"}\n'
      )
      expect(await pathExists(join(lease.worktreePath, 'local-cache', 'skip.json'))).toBe(false)
      expect(await pathExists(join(lease.worktreePath, '.env'))).toBe(false)
      expect(await pathExists(join(lease.worktreePath, 'local-cache', 'escape.local.json'))).toBe(
        false
      )
      expect(await pathExists(join(lease.worktreePath, 'secret-dir', 'private.txt'))).toBe(false)
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user inspects worktree diff and merges or discards manually when manual mode is enabled, then mainCwd mutates only on merge', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-wt-manual-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-wt-manual-pool-')
    await initGitRepo(mainCwd)
    const initialTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const fileLeases = new FileLeaseRegistry()
    const pool = new WorktreePool({ mainCwd, poolRootDir, fileLeases })
    try {
      fileLeases.acquire('worker-m1', ['tracked.ts', 'added.ts', 'to-delete.ts'])
      const lease1 = await pool.acquire('worker-m1', {
        ownedPaths: ['tracked.ts', 'added.ts', 'to-delete.ts']
      })
      await writeFile(
        join(lease1.worktreePath, 'tracked.ts'),
        'export const value = 2\nexport const next = 3\n'
      )
      await writeFile(join(lease1.worktreePath, 'added.ts'), 'export const created = true\n')
      await rm(join(lease1.worktreePath, 'to-delete.ts'))

      expect(pool.markReadyForMerge('worker-m1')?.state).toBe('ready_for_merge')

      const fullDiff = await pool.diff('worker-m1')
      expect(fullDiff.diffStat.filesChanged).toBe(3)
      expect(fullDiff.diffStat.paths).toEqual(['added.ts', 'to-delete.ts', 'tracked.ts'])
      expect(fullDiff.diffText).toContain('+export const value = 2')

      const filteredDiff = await inspectWorktreeDiff(lease1, { filePath: 'tracked.ts' })
      expect(filteredDiff.files.map((file) => file.path)).toEqual(['tracked.ts'])
      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(initialTreeHash)

      const mergeResult = await pool.merge('worker-m1')
      expect(mergeResult.committed).toBe(true)
      expect(await readFile(join(mainCwd, 'tracked.ts'), 'utf8')).toContain(
        'export const value = 2'
      )
      expect(await pathExists(join(mainCwd, 'added.ts'))).toBe(true)
      expect(await pathExists(join(mainCwd, 'to-delete.ts'))).toBe(false)
      expect(fileLeases.getLeases('worker-m1')).toEqual([])

      const postMergeHash = await computeWorkspaceTreeHash(mainCwd)
      fileLeases.acquire('worker-m2', ['tracked.ts'])
      const lease2 = await pool.acquire('worker-m2', {
        ownedPaths: ['tracked.ts']
      })
      await writeFile(join(lease2.worktreePath, 'tracked.ts'), 'export const value = 999\n')
      pool.markReadyForMerge('worker-m2')

      expect(await pool.discard('worker-m2')).toBe(true)
      expect(await computeWorkspaceTreeHash(mainCwd)).toBe(postMergeHash)
      expect(fileLeases.getLeases('worker-m2')).toEqual([])
      expect(await pathExists(lease2.worktreeRoot)).toBe(false)
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user defers cleanup when merging, then competing writers wait for lease release', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-deferred-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-deferred-pool-')
    const fileLeases = new FileLeaseRegistry()
    const pool = new WorktreePool({ mainCwd, poolRootDir, fileLeases })
    try {
      const ownedPaths = fileLeases.acquire('worker', ['app.ts'])
      const lease = await pool.acquire('worker', { ownedPaths })
      await writeFile(join(lease.worktreePath, 'app.ts'), 'export const value = 1\n')
      const result = await pool.merge('worker', { cleanupOnCommit: false })
      expect(result.committed).toBe(true)
      expect(fileLeases.tryAcquire('peer', ownedPaths).acquired).toBe(false)
      fileLeases.release('worker')
      expect(fileLeases.tryAcquire('peer', ownedPaths).acquired).toBe(true)
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user reassigns a worker when discarding edits, then the new lease survives', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-discard-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-discard-pool-')
    const fileLeases = new FileLeaseRegistry()
    const pool = new WorktreePool({ mainCwd, poolRootDir, fileLeases })
    try {
      const ownedPaths = fileLeases.acquire('worker', ['app.ts'])
      await pool.acquire('worker', { ownedPaths })
      await pool.discard('worker', () => {
        fileLeases.release('worker')
        fileLeases.acquire('worker', ['next.ts'])
      })
      expect(fileLeases.ownerOf('next.ts')).toBe('worker')
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user acquires multiple git worktrees and runs stale janitor when standby recycling is active, then checkouts isolate and prune cleanly', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-wt-pool-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-wt-pool-dir-')
    await initGitRepo(mainCwd)

    let clock = 1_000
    const pool = new WorktreePool({
      mainCwd,
      poolRootDir,
      maxStandbyWorktrees: 2,
      now: () => clock
    })
    try {
      const wave1 = await Promise.all([pool.acquire('w1'), pool.acquire('w2'), pool.acquire('w3')])
      expect(wave1.every((lease) => lease.backend === 'git-worktree')).toBe(true)
      expect(await pool.cleanup('w1')).toBe(true)
      expect(await pool.cleanup('w2')).toBe(true)
      expect(pool.standbyCount).toBe(2)

      clock = 10_000
      const reused = await pool.acquire('w4')
      expect(reused.backend).toBe('git-worktree')
      expect(pool.standbyCount).toBe(1)

      const report = await pool.pruneStaleWorktrees(5_000)
      expect(report.prunedCount).toBe(1)
      expect(report.errors).toEqual([])
    } finally {
      await pool.cleanupAll()
    }
    expect(await readdir(poolRootDir)).toEqual([])
  })

  it('user runs Bash commands when bulkhead guard is active, then cross-worktree and git-config hazards block with safe alternatives', async () => {
    const guard = createBulkheadGuardInterceptor()
    const signal = new AbortController().signal

    const blockedCommands = [
      'pkill -f vitest',
      'killall node',
      'kill -9 -1',
      'git add -A',
      'git add .',
      'git config core.hooksPath /tmp/evil',
      'git -c core.hooksPath=/tmp/evil status',
      'git --git-dir=/tmp/main/.git status',
      'env GIT_DIR=/tmp/main/.git git status',
      'git worktree remove /tmp/other'
    ]
    for (const command of blockedCommands) {
      const decision = await guard.beforeToolCall?.({
        toolCallId: 'bulk-block',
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
      'git add src/app.ts',
      'git config --get user.name',
      'kill 12345'
    ]
    for (const command of allowedCommands) {
      const decision = await guard.beforeToolCall?.({
        toolCallId: 'bulk-allow',
        toolName: 'Bash',
        input: { command },
        cwd: '/workspace',
        signal
      })
      expect(decision).toEqual({ action: 'allow' })
    }
  })

  it('user configures worker Bash when running inside a worktree, then hooks mask, cwd confines, and unsupported sandbox fails closed', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ps-wt-sb-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ps-wt-sb-pool-')
    await initGitRepo(mainCwd)
    await mkdir(join(mainCwd, '.git', 'hooks'), { recursive: true })

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      const lease = await pool.acquire('worker-sb')
      const canonicalMainGit = await realpath(join(mainCwd, '.git'))
      const protectedInfo = await resolveWorktreeProtectedPaths(lease.worktreePath)
      expect(protectedInfo.commonGitDir).toBe(canonicalMainGit)
      expect(protectedInfo.protectedPaths).toContain(join(canonicalMainGit, 'hooks'))
      expect(protectedInfo.protectedPaths).toContain(join(canonicalMainGit, 'config'))

      // Sandbox support gate enforces an active OS sandbox unless allowUnsandboxed is explicit.
      expect(() =>
        assertWritableWorkerSandboxSupported({
          sandbox: 'none'
        })
      ).toThrow(/sandbox/i)
      expect(() =>
        assertWritableWorkerSandboxSupported({
          sandbox: 'auto',
          activeSandbox: 'none',
          platform: process.platform
        })
      ).toThrow(/sandbox/i)
      expect(
        assertWritableWorkerSandboxSupported({
          sandbox: 'auto',
          activeSandbox: 'seatbelt',
          platform: process.platform
        })
      ).toBe('seatbelt')
      expect(
        assertWritableWorkerSandboxSupported({
          sandbox: 'none',
          allowUnsandboxed: true
        })
      ).toBe('none')

      // Read-only mode with sandbox: 'none' fails closed before spawning.
      const readOnlyNoSandbox = createWorktreeWorkerBashOperations(lease.worktreePath, {
        sandbox: 'none',
        sandboxMode: 'read-only'
      })
      await expect(
        readOnlyNoSandbox.exec('pwd', lease.worktreePath, {
          timeoutMs: 1_000,
          signal: new AbortController().signal,
          onStdout: () => {},
          onStderr: () => {}
        })
      ).rejects.toThrow(/sandbox/i)

      // In-worktree execution runs inside the assigned worktree and strips host env.
      const workerOps = createWorktreeWorkerBashOperations(lease.worktreePath, {
        sandbox: 'none'
      })
      const stdout: string[] = []
      // Git Bash prints MSYS paths for pwd. Ask Node for the native path on every platform.
      const res = await workerOps.exec('node -p "process.cwd()"', lease.worktreePath, {
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        gitWriteAccess: 'metadata',
        gitInspection: 'status',
        onStdout: (chunk) => stdout.push(chunk),
        onStderr: () => {}
      })
      expect(res.exitCode).toBe(0)
      expect(await realpath(stdout.join('').trim())).toBe(await realpath(lease.worktreePath))

      // Escaping cwd is rejected before touching local bash execution.
      await expect(
        workerOps.exec('pwd', mainCwd, {
          timeoutMs: 1_000,
          signal: new AbortController().signal,
          onStdout: () => {},
          onStderr: () => {}
        })
      ).rejects.toThrow(/outside assigned worktree/)
    } finally {
      await pool.cleanupAll()
    }
  })
})
