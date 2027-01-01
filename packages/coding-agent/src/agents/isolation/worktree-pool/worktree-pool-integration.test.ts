import { ChildProcess, type SpawnOptions } from 'node:child_process'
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
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildHardenedGitEnv, runGit } from '../../../workspace/snapshot'
import { LINUX_BWRAP_EXEC } from '../../../tools/operations/sandbox/bwrap'
import { isSeatbeltAvailable, MACOS_SANDBOX_EXEC } from '../../../tools/operations/sandbox/seatbelt'
import { createBulkheadGuardInterceptor, detectBulkheadBashHazard } from './bulkhead-guard'
import { resolveWorktreeProtectedPaths } from './sandbox'
import { WorktreePool } from './pool'
import { assertWritableWorkerSandboxSupported, createWorktreeWorkerBashOperations } from './sandbox'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'

afterEach(removeTemporaryPaths)

function createFakeChildProcess() {
  const child = new ChildProcess()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.defineProperty(child, 'stdout', { value: stdout, configurable: true })
  Object.defineProperty(child, 'stderr', { value: stderr, configurable: true })
  Object.defineProperty(child, 'pid', { value: 5151, configurable: true })
  return { child, stdout, stderr }
}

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
  it('user opens a linked workspace when the real path is denied, then the copy excludes the same files', async () => {
    const real = await createTemporaryWorkspace('mico-wt-denied-real-')
    const links = await createTemporaryWorkspace('mico-wt-denied-link-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-denied-pool-')
    const mainCwd = join(links, 'project')
    await symlink(real, mainCwd, process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(real, 'private.txt'), 'private')
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    try {
      await expect(pool.acquire('blocked', { deniedReadPaths: [real] })).rejects.toThrow(
        /deniedReadPaths/
      )
      const lease = await pool.acquire('filtered', { deniedReadPaths: [join(real, 'private.txt')] })
      expect(await pathExists(join(lease.worktreePath, 'private.txt'))).toBe(false)
    } finally {
      await pool.cleanupAll()
    }
  })

  it.each([true, false])(
    'user denies files when creating a worker (git=%s), then the copy omits them without staging deletions',
    async (git) => {
      const mainCwd = await createTemporaryWorkspace('mico-wt-deny-main-')
      const poolRootDir = await createTemporaryWorkspace('mico-wt-deny-pool-')
      if (git) await initGitRepo(mainCwd)
      await writeFile(join(mainCwd, 'tracked.ts'), 'private data')
      await writeFile(join(mainCwd, 'allowed.ts'), 'original')
      await mkdir(join(mainCwd, 'restricted'))
      await writeFile(join(mainCwd, 'restricted', 'record.txt'), 'private')
      await writeFile(join(mainCwd, '.gitignore'), 'restricted/\n')
      await writeFile(join(mainCwd, '.worktreeinclude'), 'restricted/**\n')
      const pool = new WorktreePool({
        mainCwd,
        poolRootDir,
        deniedReadPaths: [join(mainCwd, 'tracked.ts')]
      })
      try {
        const lease = await pool.acquire('filtered', {
          deniedReadPaths: ['restricted'],
          ownedPaths: ['allowed.ts']
        })
        expect(await pathExists(join(lease.worktreePath, 'tracked.ts'))).toBe(false)
        expect(await pathExists(join(lease.worktreePath, 'restricted', 'record.txt'))).toBe(false)
        expect(await readFile(join(lease.worktreePath, 'allowed.ts'), 'utf8')).toBe('original')
        await writeFile(join(lease.worktreePath, 'allowed.ts'), 'changed')
        expect((await pool.diff('filtered')).diffStat.paths).toEqual(['allowed.ts'])
        expect((await pool.merge('filtered')).committed).toBe(true)
        expect(await readFile(join(mainCwd, 'tracked.ts'), 'utf8')).toBe('private data')
        expect(await readFile(join(mainCwd, 'restricted', 'record.txt'), 'utf8')).toBe('private')
      } finally {
        await pool.cleanupAll()
      }
    }
  )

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

    // Duplicate active runId is rejected.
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

  it('user prunes orphans when metadata is unknown, then recorded worktrees survive', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-prune-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-prune-pool-')
    const pool = new WorktreePool({ mainCwd, poolRootDir, now: () => Date.now() + 60_000 })
    for (const name of ['active', 'standby', 'orphan']) {
      await mkdir(join(poolRootDir, name))
    }
    await writeFile(join(poolRootDir, 'active.meta.json'), '{"version":42}')
    await writeFile(join(poolRootDir, 'standby.standby.json'), '{"version":42}')

    const report = await pool.pruneStaleWorktrees(1000)
    expect(report.prunedPaths).toEqual([join(poolRootDir, 'orphan')])
    expect((await readdir(poolRootDir)).sort()).toEqual([
      'active',
      'active.meta.json',
      'standby',
      'standby.standby.json'
    ])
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

  it('user runs git config or hook override commands when bulkhead guard is active, then tampering blocks while read-only queries pass', async () => {
    const guard = createBulkheadGuardInterceptor()
    const signal = new AbortController().signal

    const blockedCommands = [
      'git config core.hooksPath /tmp/evil',
      'git config --local core.hooksPath /tmp/evil',
      'git config --global core.hooksPath /tmp/evil',
      'git config --worktree user.name evil',
      'git config --add core.hooksPath /tmp/evil',
      'git config --replace-all core.hooksPath /tmp/evil',
      'git config --unset core.hooksPath',
      'git config -e',
      'git config --edit',
      'git config set core.hooksPath /tmp/evil',
      'git config unset core.hooksPath',
      'git config -f .git/config core.hooksPath /tmp/evil',
      'git -c core.hooksPath=/tmp/evil status',
      'git -ccore.hooksPath=/tmp/evil commit -m x',
      'git -c CORE.HOOKSPATH=./hooks status',
      'git --config-env=core.hooksPath=EVIL status',
      'git --config-env core.hooksPath=EVIL status',
      'git -c core.fsmonitor=/tmp/evil status',
      'git -c diff.external=/tmp/evil diff',
      'git -c filter.evil.clean=/tmp/evil status',
      'git -c alias.pwn=!id pwn',
      'git --git-dir=/tmp/main/.git status',
      'git --work-tree=/tmp/main status',
      "GIT_CONFIG_PARAMETERS='core.hooksPath=/tmp/evil' git status",
      'env GIT_DIR=/tmp/main/.git git status',
      'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/evil git status',
      'sh -c "git -c core.hooksPath=/tmp/evil status"',
      'git worktree add /tmp/sneaky HEAD'
    ]
    for (const command of blockedCommands) {
      const decision = await guard.beforeToolCall?.({
        toolCallId: 'bash-git-block',
        toolName: 'Bash',
        input: { command },
        cwd: '/workspace',
        signal
      })
      expect(decision).toMatchObject({ action: 'block' })
      expect(detectBulkheadBashHazard(command)).toContain('Safe alternative:')
    }

    const allowedCommands = [
      'git config --list',
      'git config -l',
      'git config --get user.name',
      'git config user.name',
      'git config get user.name',
      'git -c color.ui=false status',
      'git -c core.pager=cat log -n 5',
      'git worktree list',
      'echo "never run git config core.hooksPath or git -c core.hooksPath=/tmp"'
    ]
    for (const command of allowedCommands) {
      const decision = await guard.beforeToolCall?.({
        toolCallId: 'bash-git-ok',
        toolName: 'Bash',
        input: { command },
        cwd: '/workspace',
        signal
      })
      expect(decision).toEqual({ action: 'allow' })
    }
  })

  it('user resolves worktree protected paths when inspecting git worktrees, subpaths, and copy workspaces, then git admin targets resolve', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-prot-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-prot-pool-')
    await initGitRepo(mainCwd)
    await mkdir(join(mainCwd, 'src', 'nested'), { recursive: true })
    await writeFile(join(mainCwd, 'src', 'nested', 'mod.ts'), 'export const ok = true\n')

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-prot-paths')

    const canonicalMainGit = await realpath(join(mainCwd, '.git'))
    const canonicalWorktreeGitFile = await realpath(join(lease.worktreeRoot, '.git'))
    const resolved = await resolveWorktreeProtectedPaths(lease.worktreePath)

    expect(resolved.worktreeGitFile).toBe(canonicalWorktreeGitFile)
    expect(resolved.commonGitDir).toBe(canonicalMainGit)
    expect(resolved.gitDir).toContain(join(canonicalMainGit, 'worktrees'))
    expect(resolved.protectedPaths).toContain(canonicalWorktreeGitFile)
    expect(resolved.protectedPaths).toContain(resolved.gitDir)
    expect(resolved.protectedPaths).toContain(canonicalMainGit)
    expect(resolved.protectedPaths).toContain(join(canonicalMainGit, 'hooks'))
    expect(resolved.protectedPaths).toContain(join(canonicalMainGit, 'config'))

    // Inspecting a nested directory inside the worktree resolves the same admin paths.
    const nestedResolved = await resolveWorktreeProtectedPaths(
      join(lease.worktreePath, 'src', 'nested')
    )
    expect(nestedResolved).toEqual(resolved)

    // Inspecting the main repo directly (.git directory) protects .git, hooks, and config.
    const mainResolved = await resolveWorktreeProtectedPaths(mainCwd)
    expect(mainResolved.worktreeGitFile).toBeNull()
    expect(mainResolved.gitDir).toBe(canonicalMainGit)
    expect(mainResolved.commonGitDir).toBe(canonicalMainGit)
    expect(mainResolved.protectedPaths).toEqual([
      canonicalMainGit,
      join(canonicalMainGit, 'hooks'),
      join(canonicalMainGit, 'config')
    ])

    // Synthetic relative gitdir pointer without commondir falls back to parent `.git`.
    const syntheticRoot = await createTemporaryWorkspace('mico-wt-synth-')
    const syntheticGitDir = join(syntheticRoot, 'repo', '.git', 'worktrees', 'w1')
    const syntheticWt = join(syntheticRoot, 'wt')
    await mkdir(syntheticGitDir, { recursive: true })
    await mkdir(syntheticWt, { recursive: true })
    await writeFile(join(syntheticWt, '.git'), 'gitdir: ../repo/.git/worktrees/w1\n')
    const syntheticResolved = await resolveWorktreeProtectedPaths(syntheticWt)
    const canonicalSyntheticCommon = await realpath(join(syntheticRoot, 'repo', '.git'))
    expect(syntheticResolved.commonGitDir).toBe(canonicalSyntheticCommon)
    expect(syntheticResolved.protectedPaths).toContain(join(canonicalSyntheticCommon, 'hooks'))
    expect(syntheticResolved.protectedPaths).toContain(join(canonicalSyntheticCommon, 'config'))

    // Non-Git copy worktree reports empty protected paths.
    const nonGitDir = await createTemporaryWorkspace('mico-wt-nongit-prot-')
    const nonGitResolved = await resolveWorktreeProtectedPaths(nonGitDir)
    expect(nonGitResolved).toEqual({
      worktreeGitFile: null,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: []
    })

    await pool.cleanupAll()
  })

  it('user checks writable worker sandbox support when platform lacks Seatbelt or bwrap, then silent unsandboxed fallback is refused', () => {
    expect(() =>
      assertWritableWorkerSandboxSupported({ platform: 'win32', activeSandbox: 'none' })
    ).toThrow(/native Windows.*WSL2.*allowUnsandboxed/i)
    expect(
      assertWritableWorkerSandboxSupported({
        platform: 'win32',
        activeSandbox: 'none',
        allowUnsandboxed: true
      })
    ).toBe('none')
    expect(assertWritableWorkerSandboxSupported({ platform: 'win32', activeSandbox: 'mxc' })).toBe(
      'mxc'
    )
    expect(() =>
      assertWritableWorkerSandboxSupported({ platform: 'linux', activeSandbox: 'none' })
    ).toThrow(/require an active OS sandbox/i)
    expect(
      assertWritableWorkerSandboxSupported({ platform: 'linux', activeSandbox: 'bwrap' })
    ).toBe('bwrap')
    expect(
      assertWritableWorkerSandboxSupported({ platform: 'darwin', activeSandbox: 'seatbelt' })
    ).toBe('seatbelt')
    expect(() => assertWritableWorkerSandboxSupported({ sandbox: 'none' })).toThrow(
      /allowUnsandboxed/i
    )
    expect(assertWritableWorkerSandboxSupported({ sandbox: 'none', allowUnsandboxed: true })).toBe(
      'none'
    )
  })

  it('user limits a worker to reads when isolation is disabled, then no shell starts', async () => {
    const cwd = await createTemporaryWorkspace('mico-wt-read-only-')
    const spawnProcess = vi.fn<() => ChildProcess>(() => {
      throw new Error('Unexpected shell')
    })
    const ops = createWorktreeWorkerBashOperations(cwd, {
      sandbox: 'none',
      sandboxMode: 'read-only',
      failClosed: false,
      spawnProcess
    })
    await expect(
      ops.exec('pwd', cwd, {
        timeoutMs: 1_000,
        signal: new AbortController().signal,
        onStdout: () => {},
        onStderr: () => {}
      })
    ).rejects.toThrow(/read-only worker/i)
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('user builds worktree worker Bash operations when executing commands, then network denies, secrets scrub, hooks mask, and cwd confines', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-bash-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-bash-pool-')
    await initGitRepo(mainCwd)
    await mkdir(join(mainCwd, '.git', 'hooks'), { recursive: true })

    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const lease = await pool.acquire('worker-bash-hardened')
    const canonicalMainHooks = await realpath(join(mainCwd, '.git', 'hooks'))

    const captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
    const spawnImmediateOk = (
      command: string,
      args: readonly string[],
      options: SpawnOptions
    ): ChildProcess => {
      captured.push({ command, args, options })
      const { child, stdout, stderr } = createFakeChildProcess()
      queueMicrotask(() => {
        stdout.end()
        stderr.end()
        Object.defineProperty(child, 'exitCode', { value: 0, configurable: true })
        child.emit('exit', 0, null)
        child.emit('close', 0, null)
      })
      return child
    }

    const prevOpenAiKey = process.env.OPENAI_API_KEY
    const prevGithubToken = process.env.GITHUB_TOKEN
    process.env.OPENAI_API_KEY = 'sk-worker-secret'
    process.env.GITHUB_TOKEN = 'ghp_worker_secret'

    try {
      const seatbeltOps = createWorktreeWorkerBashOperations(lease.worktreePath, {
        sandbox: 'seatbelt',
        spawnProcess: spawnImmediateOk
      })
      await seatbeltOps.exec('git status', lease.worktreePath, {
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        onStdout: () => {},
        onStderr: () => {}
      })

      const bwrapOps = createWorktreeWorkerBashOperations(lease.worktreePath, {
        sandbox: 'bwrap',
        spawnProcess: spawnImmediateOk
      })
      await bwrapOps.exec('git status', lease.worktreePath, {
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        onStdout: () => {},
        onStderr: () => {}
      })

      // Attempting to invoke Bash with mainCwd (outside assigned worktree) is rejected fail-closed.
      await expect(
        seatbeltOps.exec('pwd', mainCwd, {
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          onStdout: () => {},
          onStderr: () => {}
        })
      ).rejects.toThrow(/outside assigned worktree/)
    } finally {
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevOpenAiKey
      if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN
      else process.env.GITHUB_TOKEN = prevGithubToken
    }

    // Seatbelt runner receives denyNetwork, scrubbed env, and main-repo hooks protection.
    expect(captured[0]?.command).toBe(MACOS_SANDBOX_EXEC)
    expect(captured[0]?.args[1]).toContain('(deny network*)')
    // Seatbelt embeds quoted paths in a profile, while bwrap receives raw argv paths.
    const deniedReads = captured[0]?.args[1].split('(deny file-read*\n')[1]?.split('\n)')[0]
    const hooksLiteral = JSON.stringify(canonicalMainHooks)
    expect(deniedReads).toContain(`(literal ${hooksLiteral})`)
    expect(deniedReads).toContain(`(subpath ${hooksLiteral})`)
    expect(captured[0]?.options.env?.OPENAI_API_KEY).toBeUndefined()
    expect(captured[0]?.options.env?.GITHUB_TOKEN).toBeUndefined()

    // bwrap runner receives --unshare-net, scrubbed env, and --tmpfs masking over main-repo hooks.
    expect(captured[1]?.command).toBe(LINUX_BWRAP_EXEC)
    expect(captured[1]?.args).toContain('--unshare-net')
    const hooksTmpfsIdx = captured[1]?.args.indexOf(canonicalMainHooks) ?? -1
    expect(hooksTmpfsIdx).toBeGreaterThan(0)
    expect(captured[1]?.args[hooksTmpfsIdx - 1]).toBe('--tmpfs')
    expect(captured[1]?.options.env?.OPENAI_API_KEY).toBeUndefined()
    expect(captured[1]?.options.env?.GITHUB_TOKEN).toBeUndefined()

    await pool.cleanupAll()
  })

  it.runIf(isSeatbeltAvailable())(
    'user runs live Seatbelt worktree worker Bash when worktree is active, then git status works while hooks read and network fail',
    async () => {
      const mainCwd = await createTemporaryWorkspace('mico-wt-live-sb-main-')
      const poolRootDir = await createTemporaryWorkspace('mico-wt-live-sb-pool-')
      await initGitRepo(mainCwd)
      const hooksDir = join(mainCwd, '.git', 'hooks')
      await mkdir(hooksDir, { recursive: true })
      const hookFile = join(hooksDir, 'pre-commit')
      await writeFile(hookFile, '#!/bin/sh\necho hook\n')

      const pool = new WorktreePool({ mainCwd, poolRootDir })
      const lease = await pool.acquire('worker-live-sb')
      const originalGitPointer = await readFile(join(lease.worktreePath, '.git'), 'utf8')
      const ops = createWorktreeWorkerBashOperations(lease.worktreePath)
      const execOpts = {
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        onStdout: () => {},
        onStderr: () => {}
      }

      // Normal read-only git inspection succeeds inside the isolated worktree.
      const gitStatus = await ops.exec('git status --short', lease.worktreePath, execOpts)
      expect(gitStatus.exitCode).toBe(0)

      // Reading main repo's .git/hooks is denied by Seatbelt.
      const readHooks = await ops.exec(
        `cat ${JSON.stringify(hookFile)}`,
        lease.worktreePath,
        execOpts
      )
      expect(readHooks.exitCode).not.toBe(0)

      // Overwriting the worktree `.git` pointer file is denied by Seatbelt.
      const tamperPointer = await ops.exec(
        'echo "gitdir: /tmp/evil" > .git',
        lease.worktreePath,
        execOpts
      )
      expect(tamperPointer.exitCode).not.toBe(0)
      expect(await readFile(join(lease.worktreePath, '.git'), 'utf8')).toBe(originalGitPointer)

      // Even if a caller passes `gitWriteAccess: 'metadata'`, worktree workers strip it and keep `.git` write-locked.
      await writeFile(join(lease.worktreePath, 'worker-file.txt'), 'change\n')
      const strippedGitWrite = await ops.exec(
        'git add worker-file.txt && git commit -m "blocked"',
        lease.worktreePath,
        { ...execOpts, gitWriteAccess: 'metadata' }
      )
      expect(strippedGitWrite.exitCode).not.toBe(0)

      // Offline default denies socket binding.
      const bindSocketScript = [
        "const net = require('node:net');",
        'const srv = net.createServer();',
        "srv.on('error', () => process.exit(2));",
        "srv.listen(0, '127.0.0.1', () => srv.close(() => process.exit(0)));"
      ].join(' ')
      const networkAttempt = await ops.exec(
        `node -e ${JSON.stringify(bindSocketScript)}`,
        lease.worktreePath,
        execOpts
      )
      expect(networkAttempt.exitCode).not.toBe(0)

      await pool.cleanupAll()
    }
  )

  // Two waves of real Git checkouts and cleanup can exceed the default timeout under suite load.
  it('user acquires 8 git worktrees concurrently when standby recycling is enabled, then checkouts succeed without fallback and recycle cleanly', {
    timeout: 15_000
  }, async () => {
    const mainCwd = await createTemporaryWorkspace('mico-wt-concurrent8-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-wt-concurrent8-pool-')
    await initGitRepo(mainCwd)
    await writeFile(join(mainCwd, '.gitignore'), 'local-cache/\n')
    await writeFile(join(mainCwd, '.worktreeinclude'), 'local-cache/**\n')
    await mkdir(join(mainCwd, 'local-cache'), { recursive: true })
    await writeFile(join(mainCwd, 'local-cache', 'seed.txt'), 'seed-v1\n')

    const pool = new WorktreePool({ mainCwd, poolRootDir, maxStandbyWorktrees: 4 })
    try {
      // 1. Wave 1: 8 concurrent acquire() calls all succeed as `git-worktree` (zero fallback to `copy`).
      const wave1 = await Promise.all(
        Array.from({ length: 8 }, (_, idx) => pool.acquire(`wave1-worker-${idx}`))
      )
      expect(wave1.every((lease) => lease.backend === 'git-worktree')).toBe(true)
      expect(new Set(wave1.map((lease) => lease.worktreePath)).size).toBe(8)

      // Mutate wave1 checkouts (dirty tracked, untracked, and .worktreeinclude files) before cleanup.
      for (let i = 0; i < wave1.length; i += 1) {
        await writeFile(join(wave1[i].worktreePath, 'tracked.ts'), `export const dirty = ${i}\n`)
        await writeFile(join(wave1[i].worktreePath, `stray-${i}.txt`), 'untracked\n')
        await writeFile(join(wave1[i].worktreePath, 'local-cache', 'extra.txt'), 'ephemeral\n')
      }

      // 2. Cleanup all 8 leases: old worktreeRoot paths disappear immediately; standby caps at 4.
      for (const lease of wave1) {
        expect(await pool.cleanup(lease.runId)).toBe(true)
        expect(await pathExists(lease.worktreeRoot)).toBe(false)
      }
      expect(pool.standbyCount).toBe(4)

      // Update main workspace dirty file + .worktreeinclude file before Wave 2 re-acquires from standby.
      await writeFile(join(mainCwd, 'tracked.ts'), 'export const value = 777\n')
      await writeFile(join(mainCwd, 'local-cache', 'seed.txt'), 'seed-v2\n')

      // 3. Restricted `deniedReadPaths` worker never consumes unfiltered standby and omits denied files.
      const restricted = await pool.acquire('wave2-restricted', {
        deniedReadPaths: ['to-delete.ts']
      })
      expect(pool.standbyCount).toBe(4)
      expect(await pathExists(join(restricted.worktreePath, 'to-delete.ts'))).toBe(false)

      // 4. Wave 2 acquires 4 normal leases from warm standby: zero leaked wave1 artifacts, fresh main overlay applied.
      const wave2 = await Promise.all(
        Array.from({ length: 4 }, (_, idx) => pool.acquire(`wave2-worker-${idx}`))
      )
      expect(pool.standbyCount).toBe(0)
      for (const lease of wave2) {
        expect(lease.backend).toBe('git-worktree')
        expect(await readFile(join(lease.worktreePath, 'tracked.ts'), 'utf8')).toBe(
          'export const value = 777\n'
        )
        expect(await readFile(join(lease.worktreePath, 'local-cache', 'seed.txt'), 'utf8')).toBe(
          'seed-v2\n'
        )
        expect(await pathExists(join(lease.worktreePath, 'local-cache', 'extra.txt'))).toBe(false)
        expect(await pathExists(join(lease.worktreePath, 'stray-0.txt'))).toBe(false)
      }

      // 5. cleanupAll() drains both active leases and warm standby checkouts leaving poolRootDir empty.
      for (const lease of wave2) {
        await pool.cleanup(lease.runId)
      }
      expect(pool.standbyCount).toBe(4)
      await pool.cleanupAll()
      expect(pool.standbyCount).toBe(0)
      expect(await readdir(poolRootDir)).toEqual([])
    } finally {
      await pool.cleanupAll()
    }
  })
})
