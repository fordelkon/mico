import { ChildProcess, type SpawnOptions } from 'node:child_process'
import { access, mkdir, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import type { BashExecOptions, ShellConfig } from '../types'
import { buildHardenedGitEnv, runGit } from '../../../workspace/snapshot'
import { createLocalBashOperations } from '../process/bash'
import { buildBwrapArgs, buildBwrapInvocation, LINUX_BWRAP_EXEC } from './bwrap'
import { resolveMxcGitFilesystemPlan } from './mxc'
import { isPathCoveredByDeniedTargets, resolveWorkspaceGitTargets } from './paths'
import {
  buildSeatbeltProfile,
  clearSeatbeltProfileCache,
  isSeatbeltAvailable,
  MACOS_SANDBOX_EXEC
} from './seatbelt'
import { createWorktreeWorkerBashOperations } from '../../../agents/isolation/worktree-pool/sandbox'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'

const TEST_SHELL: ShellConfig = { executable: '/bin/sh', arguments: ['-c'] }

function createFakeChildProcess() {
  const child = new ChildProcess()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.defineProperty(child, 'stdout', { value: stdout, configurable: true })
  Object.defineProperty(child, 'stderr', { value: stderr, configurable: true })
  Object.defineProperty(child, 'pid', { value: 6262, configurable: true })
  return { child, stdout, stderr }
}

function createImmediateSpawner(
  captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }>,
  exitCode = 0,
  stderrText = ''
) {
  return (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    captured.push({ command, args, options })
    const { child, stdout, stderr } = createFakeChildProcess()
    queueMicrotask(() => {
      stdout.end()
      stderr.end(stderrText)
      Object.defineProperty(child, 'exitCode', { value: exitCode, configurable: true })
      child.emit('exit', exitCode, null)
      child.emit('close', exitCode, null)
    })
    return child
  }
}

function findMountIndex(
  args: readonly string[],
  flag: '--bind' | '--ro-bind',
  source: string,
  target: string
): number {
  for (let i = 0; i + 2 < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] === source && args[i + 2] === target) {
      return i
    }
  }
  return -1
}

function makeExecOptions(overrides: Partial<BashExecOptions> = {}) {
  let out = ''
  let err = ''
  const options: BashExecOptions = {
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    onStdout: (chunk) => {
      out += chunk
    },
    onStderr: (chunk) => {
      err += chunk
    },
    ...overrides
  }
  return {
    options,
    stdout: () => out,
    stderr: () => err
  }
}

async function initTempGitRepo(cwd: string): Promise<void> {
  const env = buildHardenedGitEnv()
  await runGit('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet'], { cwd, env })
  await runGit('git', ['config', 'user.email', 'sandbox@mico.local'], { cwd, env })
  await runGit('git', ['config', 'user.name', 'Mico Sandbox'], { cwd, env })
  await writeFile(join(cwd, 'base.txt'), 'base\n')
  await runGit('git', ['add', 'base.txt'], { cwd, env })
  await runGit('git', ['commit', '-m', 'base commit', '--quiet'], { cwd, env })
}

describe('OS sandbox scoped .git write support', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  describe('resolveWorkspaceGitTargets', () => {
    it('user resolves workspace Git targets when inspecting repos and worktrees, then valid targets resolve and unsafe ones fail closed', async () => {
      const regularRepo = await createTemporaryWorkspace('mico-git-targets-regular-')
      const canonicalRegular = await realpath(regularRepo)
      expect(resolveWorkspaceGitTargets(canonicalRegular)).toEqual({
        kind: 'missing',
        dotGitPath: join(canonicalRegular, '.git')
      })

      // Missing `.git` covered by deniedReadTargets fails closed.
      expect(
        resolveWorkspaceGitTargets(canonicalRegular, [join(canonicalRegular, '.git')])
      ).toEqual({ kind: 'unavailable' })

      await mkdir(join(regularRepo, '.git', 'hooks'), { recursive: true })
      expect(resolveWorkspaceGitTargets(canonicalRegular)).toEqual({
        kind: 'directory',
        dotGitPath: join(canonicalRegular, '.git'),
        gitDir: join(canonicalRegular, '.git'),
        commonGitDir: join(canonicalRegular, '.git')
      })

      // Denied target either containing or inside `.git` refuses unlock.
      expect(
        resolveWorkspaceGitTargets(canonicalRegular, [join(canonicalRegular, '.git', 'config')])
      ).toEqual({ kind: 'unavailable' })
      expect(resolveWorkspaceGitTargets(canonicalRegular, [canonicalRegular])).toEqual({
        kind: 'unavailable'
      })
      expect(
        isPathCoveredByDeniedTargets(join(canonicalRegular, '.git'), [
          join(canonicalRegular, '.GIT', 'HOOKS')
        ])
      ).toBe(process.platform === 'darwin' || process.platform === 'win32')

      // Symlinked `.git` fails closed.
      const symlinkRepo = await createTemporaryWorkspace('mico-git-targets-symlink-')
      const canonicalSymlink = await realpath(symlinkRepo)
      await symlink(join(regularRepo, '.git'), join(symlinkRepo, '.git'))
      expect(resolveWorkspaceGitTargets(canonicalSymlink)).toEqual({ kind: 'unavailable' })

      // Invalid / NUL-byte / oversized `.git` pointer files fail closed.
      const invalidRepo = await createTemporaryWorkspace('mico-git-targets-invalid-')
      const canonicalInvalid = await realpath(invalidRepo)
      await writeFile(join(invalidRepo, '.git'), 'not-a-gitdir-pointer\n')
      expect(resolveWorkspaceGitTargets(canonicalInvalid)).toEqual({ kind: 'unavailable' })

      await writeFile(join(invalidRepo, '.git'), 'gitdir: ../missing\0evil\n')
      expect(resolveWorkspaceGitTargets(canonicalInvalid)).toEqual({ kind: 'unavailable' })

      await writeFile(join(invalidRepo, '.git'), `gitdir: ${'a'.repeat(5000)}\n`)
      expect(resolveWorkspaceGitTargets(canonicalInvalid)).toEqual({ kind: 'unavailable' })

      // Linked worktree with explicit `commondir` resolves both `gitDir` and `commonGitDir`.
      const worktreeRoot = await createTemporaryWorkspace('mico-git-targets-wt-')
      const canonicalRoot = await realpath(worktreeRoot)
      const mainGitDir = join(canonicalRoot, 'main', '.git')
      const wtGitDir = join(mainGitDir, 'worktrees', 'wt-1')
      const wtDir = join(canonicalRoot, 'wt-1')
      await mkdir(wtGitDir, { recursive: true })
      await mkdir(wtDir, { recursive: true })
      await writeFile(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
      await writeFile(join(wtGitDir, 'commondir'), '../..\n')

      expect(resolveWorkspaceGitTargets(wtDir)).toEqual({
        kind: 'worktree',
        dotGitPath: join(wtDir, '.git'),
        gitDir: wtGitDir,
        commonGitDir: mainGitDir
      })

      // Denied target covering `commonGitDir` or its hooks refuses unlock.
      expect(resolveWorkspaceGitTargets(wtDir, [join(mainGitDir, 'hooks')])).toEqual({
        kind: 'unavailable'
      })
      expect(resolveWorkspaceGitTargets(wtDir, [mainGitDir])).toEqual({
        kind: 'unavailable'
      })

      // Linked worktree without `commondir` falls back from `worktrees/<name>` to main `.git`.
      const wtNoCommon = join(canonicalRoot, 'wt-2')
      const wtNoCommonGitDir = join(mainGitDir, 'worktrees', 'wt-2')
      await mkdir(wtNoCommonGitDir, { recursive: true })
      await mkdir(wtNoCommon, { recursive: true })
      await writeFile(join(wtNoCommon, '.git'), '../main/.git/worktrees/wt-2\n')
      expect(resolveWorkspaceGitTargets(wtNoCommon)).toEqual({ kind: 'unavailable' })
      await writeFile(join(wtNoCommon, '.git'), 'gitdir: ../main/.git/worktrees/wt-2\n')
      expect(resolveWorkspaceGitTargets(wtNoCommon)).toEqual({
        kind: 'worktree',
        dotGitPath: join(wtNoCommon, '.git'),
        gitDir: wtNoCommonGitDir,
        commonGitDir: mainGitDir
      })
    })
  })

  describe('buildSeatbeltProfile scoped Git rules', () => {
    it('user builds Seatbelt profiles when setting gitWriteAccess, then default stays unchanged and scoped rules lock sensitive paths', async () => {
      const cwd = await createTemporaryWorkspace('mico-sb-git-profile-')
      const canonicalCwd = await realpath(cwd)
      const dotGit = join(canonicalCwd, '.git')

      // Missing `.git`: metadata does not unlock; config unlocks `.git` while locking hooks + unlink.
      const defaultMissing = buildSeatbeltProfile(cwd, { denyHostCredentialReads: false })
      const noneMissing = buildSeatbeltProfile(cwd, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'none'
      })
      const metadataMissing = buildSeatbeltProfile(cwd, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'metadata'
      })
      expect(noneMissing).toBe(defaultMissing)
      expect(metadataMissing).toBe(defaultMissing)
      expect(defaultMissing).not.toContain('(deny file-write-unlink')

      const configMissing = buildSeatbeltProfile(cwd, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'config'
      })
      expect(configMissing).toContain(
        `(allow file-write*\n  (subpath ${JSON.stringify(dotGit)})\n)`
      )
      expect(configMissing).toContain(`(subpath ${JSON.stringify(`${dotGit}/hooks`)})`)
      expect(configMissing).toContain(
        `(deny file-write-unlink\n  (literal ${JSON.stringify(dotGit)})`
      )

      // Regular `.git` directory.
      await mkdir(join(cwd, '.git', 'hooks'), { recursive: true })
      const metadataRegular = buildSeatbeltProfile(cwd, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'metadata'
      })
      expect(metadataRegular).toContain(
        `(allow file-write*\n  (subpath ${JSON.stringify(dotGit)})\n)`
      )
      expect(metadataRegular).toContain(`(subpath ${JSON.stringify(`${dotGit}/hooks`)})`)
      expect(metadataRegular).toContain(`(literal ${JSON.stringify(`${dotGit}/config`)})`)
      expect(metadataRegular).toContain(`(literal ${JSON.stringify(`${dotGit}/config.lock`)})`)
      expect(metadataRegular).toContain(`(literal ${JSON.stringify(`${dotGit}/config.worktree`)})`)
      expect(metadataRegular).toContain(`(literal ${JSON.stringify(`${dotGit}/info/attributes`)})`)
      expect(metadataRegular).toContain('(deny file-write-unlink')

      const configRegular = buildSeatbeltProfile(cwd, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'config'
      })
      expect(configRegular).toContain(
        `(allow file-write*\n  (subpath ${JSON.stringify(dotGit)})\n)`
      )
      expect(configRegular).toContain(`(subpath ${JSON.stringify(`${dotGit}/hooks`)})`)
      expect(configRegular).not.toContain(`(literal ${JSON.stringify(`${dotGit}/config`)})`)
      expect(configRegular).not.toContain(`(literal ${JSON.stringify(`${dotGit}/config.lock`)})`)

      // `read-only` ignores `gitWriteAccess: 'config'`.
      const readOnlyProfile = buildSeatbeltProfile(cwd, {
        sandboxMode: 'read-only',
        denyHostCredentialReads: false,
        gitWriteAccess: 'config'
      })
      expect(readOnlyProfile).not.toContain(dotGit)

      // Linked worktree unlocks `gitDir` and `commonGitDir`, while locking `.git` pointer file.
      const wtParent = await createTemporaryWorkspace('mico-sb-git-wt-')
      const canonicalWtParent = await realpath(wtParent)
      const mainGit = join(canonicalWtParent, 'main', '.git')
      const wtGitDir = join(mainGit, 'worktrees', 'wt')
      const wtDir = join(canonicalWtParent, 'wt')
      await mkdir(wtGitDir, { recursive: true })
      await mkdir(wtDir, { recursive: true })
      await writeFile(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
      await writeFile(join(wtGitDir, 'commondir'), '../..\n')

      const wtProfile = buildSeatbeltProfile(wtDir, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'metadata'
      })
      expect(wtProfile).toContain(`(subpath ${JSON.stringify(wtGitDir)})`)
      expect(wtProfile).toContain(`(subpath ${JSON.stringify(mainGit)})`)
      expect(wtProfile).toContain(`(literal ${JSON.stringify(join(wtDir, '.git'))})`)
      expect(wtProfile).toContain(`(subpath ${JSON.stringify(`${mainGit}/hooks`)})`)
      expect(wtProfile).toContain(`(literal ${JSON.stringify(`${mainGit}/config`)})`)

      // SBPL profile cache returns identical output on warm hits and invalidates across proxy port changes.
      const warmHit = buildSeatbeltProfile(wtDir, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'metadata'
      })
      expect(warmHit).toBe(wtProfile)
      const withProxyA = buildSeatbeltProfile(wtDir, {
        denyHostCredentialReads: false,
        networkPolicy: 'allowlist-proxy',
        egressProxy: { httpPort: 43111 }
      })
      const withProxyB = buildSeatbeltProfile(wtDir, {
        denyHostCredentialReads: false,
        networkPolicy: 'allowlist-proxy',
        egressProxy: { httpPort: 43112 }
      })
      expect(withProxyA).toContain('localhost:43111')
      expect(withProxyB).toContain('localhost:43112')
      expect(withProxyB).not.toContain('localhost:43111')
      clearSeatbeltProfileCache()
      expect(
        buildSeatbeltProfile(wtDir, {
          denyHostCredentialReads: false,
          gitWriteAccess: 'metadata'
        })
      ).toBe(wtProfile)
    })
  })

  describe('buildBwrapInvocation scoped Git rules & env parity', () => {
    it('user builds bwrap invocations when configuring gitWriteAccess on repos and worktrees, then mounts stay top-down and stubs clean up', async () => {
      const cwd = await createTemporaryWorkspace('mico-bwrap-git-regular-')
      const canonicalCwd = await realpath(cwd)
      const dotGit = join(canonicalCwd, '.git')
      await mkdir(join(cwd, '.git', 'info'), { recursive: true })
      await mkdir(join(cwd, 'nested', '.git'), { recursive: true })
      await writeFile(join(cwd, '.git', 'config'), '[core]\n')
      await writeFile(join(cwd, '.git', 'config.worktree'), '[user]\n')
      await writeFile(join(cwd, '.git', 'info', 'attributes'), '*.bin binary\n')

      // `none` produces exact same args as omitted.
      const defaultArgs = buildBwrapArgs(cwd, TEST_SHELL, 'git status', undefined, {
        denyHostCredentialReads: false
      })
      const noneArgs = buildBwrapArgs(cwd, TEST_SHELL, 'git status', undefined, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'none'
      })
      expect(noneArgs).toEqual(defaultArgs)
      expect(findMountIndex(defaultArgs, '--ro-bind', dotGit, dotGit)).toBeGreaterThan(-1)

      // `metadata`: `.git` pinned writable, hooks stubbed (missing), config/worktree/attributes ro-bound, config.lock stubbed.
      const metaInvocation = buildBwrapInvocation(cwd, TEST_SHELL, 'git commit -m ok', undefined, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'metadata'
      })
      const metaArgs = metaInvocation.args
      expect(findMountIndex(metaArgs, '--ro-bind', dotGit, dotGit)).toBe(-1)
      const gitPinIdx = findMountIndex(metaArgs, '--bind', dotGit, dotGit)
      const infoPinIdx = findMountIndex(
        metaArgs,
        '--bind',
        join(dotGit, 'info'),
        join(dotGit, 'info')
      )
      const configRoIdx = findMountIndex(
        metaArgs,
        '--ro-bind',
        join(dotGit, 'config'),
        join(dotGit, 'config')
      )
      const worktreeCfgRoIdx = findMountIndex(
        metaArgs,
        '--ro-bind',
        join(dotGit, 'config.worktree'),
        join(dotGit, 'config.worktree')
      )
      const attrsRoIdx = findMountIndex(
        metaArgs,
        '--ro-bind',
        join(dotGit, 'info', 'attributes'),
        join(dotGit, 'info', 'attributes')
      )
      const hooksStubIdx = findMountIndex(metaArgs, '--ro-bind', '/dev/null', join(dotGit, 'hooks'))
      const configLockStubIdx = findMountIndex(
        metaArgs,
        '--ro-bind',
        '/dev/null',
        join(dotGit, 'config.lock')
      )
      expect(gitPinIdx).toBeGreaterThan(-1)
      expect(infoPinIdx).toBeGreaterThan(gitPinIdx)
      expect(configRoIdx).toBeGreaterThan(gitPinIdx)
      expect(worktreeCfgRoIdx).toBeGreaterThan(gitPinIdx)
      expect(attrsRoIdx).toBeGreaterThan(infoPinIdx)
      expect(hooksStubIdx).toBeGreaterThan(gitPinIdx)
      expect(configLockStubIdx).toBeGreaterThan(gitPinIdx)

      // Nested `nested/.git` remains read-only bound!
      expect(
        findMountIndex(
          metaArgs,
          '--ro-bind',
          join(canonicalCwd, 'nested', '.git'),
          join(canonicalCwd, 'nested', '.git')
        )
      ).toBeGreaterThan(-1)

      // Stub cleanup removes materialized 0-byte `hooks` and `config.lock` stubs.
      await writeFile(join(dotGit, 'hooks'), '')
      await writeFile(join(dotGit, 'config.lock'), '')
      metaInvocation.cleanup()
      await expect(access(join(dotGit, 'hooks'))).rejects.toThrow('ENOENT')
      await expect(access(join(dotGit, 'config.lock'))).rejects.toThrow('ENOENT')

      // `config`: creates existing hooks dir -> `--ro-bind` hooks, leaves config & config.lock unlocked.
      await mkdir(join(cwd, '.git', 'hooks'), { recursive: true })
      const configArgs = buildBwrapArgs(cwd, TEST_SHELL, 'git config --local a b', undefined, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'config'
      })
      expect(findMountIndex(configArgs, '--bind', dotGit, dotGit)).toBeGreaterThan(-1)
      expect(
        findMountIndex(configArgs, '--ro-bind', join(dotGit, 'hooks'), join(dotGit, 'hooks'))
      ).toBeGreaterThan(-1)
      expect(
        findMountIndex(configArgs, '--ro-bind', join(dotGit, 'config'), join(dotGit, 'config'))
      ).toBe(-1)
      expect(
        findMountIndex(configArgs, '--ro-bind', '/dev/null', join(dotGit, 'config.lock'))
      ).toBe(-1)

      // `read-only` ignores `gitWriteAccess: 'config'`.
      const roArgs = buildBwrapArgs(cwd, TEST_SHELL, 'git status', undefined, {
        sandboxMode: 'read-only',
        denyHostCredentialReads: false,
        gitWriteAccess: 'config'
      })
      expect(findMountIndex(roArgs, '--bind', dotGit, dotGit)).toBe(-1)

      // Linked worktree: keeps `.git` pointer read-only, binds `commonGitDir` & `gitDir` top-down before overlays.
      const wtParent = await createTemporaryWorkspace('mico-bwrap-git-wt-')
      const canonicalWtParent = await realpath(wtParent)
      const mainGit = join(canonicalWtParent, 'main', '.git')
      const wtGitDir = join(mainGit, 'worktrees', 'wt-a')
      const wtDir = join(canonicalWtParent, 'wt-a')
      await mkdir(join(mainGit, 'hooks'), { recursive: true })
      await mkdir(join(mainGit, 'info'), { recursive: true })
      await mkdir(wtGitDir, { recursive: true })
      await mkdir(wtDir, { recursive: true })
      await writeFile(join(mainGit, 'config'), '[core]\n')
      await writeFile(join(mainGit, 'info', 'attributes'), '*.bin binary\n')
      await writeFile(join(wtGitDir, 'config.worktree'), '[user]\n')
      await writeFile(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
      await writeFile(join(wtGitDir, 'commondir'), '../..\n')

      const wtArgs = buildBwrapArgs(wtDir, TEST_SHELL, 'git commit -m ok', undefined, {
        denyHostCredentialReads: false,
        gitWriteAccess: 'metadata'
      })
      const commonBindIdx = findMountIndex(wtArgs, '--bind', mainGit, mainGit)
      const wtGitBindIdx = findMountIndex(wtArgs, '--bind', wtGitDir, wtGitDir)
      const pointerRoIdx = findMountIndex(
        wtArgs,
        '--ro-bind',
        join(wtDir, '.git'),
        join(wtDir, '.git')
      )
      const commonHooksRoIdx = findMountIndex(
        wtArgs,
        '--ro-bind',
        join(mainGit, 'hooks'),
        join(mainGit, 'hooks')
      )
      const commonConfigRoIdx = findMountIndex(
        wtArgs,
        '--ro-bind',
        join(mainGit, 'config'),
        join(mainGit, 'config')
      )
      const wtConfigRoIdx = findMountIndex(
        wtArgs,
        '--ro-bind',
        join(wtGitDir, 'config.worktree'),
        join(wtGitDir, 'config.worktree')
      )
      const commonConfigLockStubIdx = findMountIndex(
        wtArgs,
        '--ro-bind',
        '/dev/null',
        join(mainGit, 'config.lock')
      )
      expect(commonBindIdx).toBeGreaterThan(-1)
      expect(wtGitBindIdx).toBeGreaterThan(commonBindIdx)
      expect(pointerRoIdx).toBeGreaterThan(wtGitBindIdx)
      expect(commonHooksRoIdx).toBeGreaterThan(wtGitBindIdx)
      expect(commonConfigRoIdx).toBeGreaterThan(wtGitBindIdx)
      expect(wtConfigRoIdx).toBeGreaterThan(wtGitBindIdx)
      expect(commonConfigLockStubIdx).toBeGreaterThan(commonConfigRoIdx)
    })

    it('user runs sandboxed Bash when Git write scope varies, then bwrap git env parity and scoped denial notices apply', async () => {
      const cwd = await createTemporaryWorkspace('mico-bwrap-env-parity-')
      await mkdir(join(cwd, '.git'), { recursive: true })
      const captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> =
        []

      const bwrapOps = createLocalBashOperations({
        sandbox: 'bwrap',
        denyHostCredentialReads: false,
        spawnProcess: createImmediateSpawner(captured)
      })
      await bwrapOps.exec('git status', cwd, makeExecOptions().options)
      await bwrapOps.exec('git init', cwd, makeExecOptions({ gitWriteAccess: 'config' }).options)

      expect(captured[0]?.command).toBe(LINUX_BWRAP_EXEC)
      expect(captured[0]?.options.env?.GIT_OPTIONAL_LOCKS).toBe('0')
      expect(captured[0]?.options.env?.GIT_TERMINAL_PROMPT).toBe('0')
      expect(captured[0]?.options.env?.GIT_TEMPLATE_DIR).toBeUndefined()

      expect(captured[1]?.command).toBe(LINUX_BWRAP_EXEC)
      expect(captured[1]?.options.env?.GIT_OPTIONAL_LOCKS).toBe('0')
      expect(captured[1]?.options.env?.GIT_TERMINAL_PROMPT).toBe('0')
      expect(captured[1]?.options.env?.GIT_TEMPLATE_DIR).toBe('')

      // Verify sandbox denial diagnostic notices per gitWriteAccess scope and absence of stale AGENTS.md.
      const runDenialNotice = async (gitWriteAccess?: 'none' | 'metadata' | 'config') => {
        const denyCaptured: Array<{
          command: string
          args: readonly string[]
          options: SpawnOptions
        }> = []
        const ops = createLocalBashOperations({
          sandbox: 'seatbelt',
          denyHostCredentialReads: false,
          spawnProcess: createImmediateSpawner(denyCaptured, 1, 'Operation not permitted\n')
        })
        const { options, stderr } = makeExecOptions({ gitWriteAccess })
        await ops.exec('echo bad > .git/hooks/pre-commit', cwd, options)
        return stderr()
      }

      const noneNotice = await runDenialNotice('none')
      expect(noneNotice).not.toContain('AGENTS.md')
      expect(noneNotice).toContain('standalone Git write commands require approval')

      const metadataNotice = await runDenialNotice('metadata')
      expect(metadataNotice).not.toContain('AGENTS.md')
      expect(metadataNotice).toContain('repository Git metadata writes permitted')
      expect(metadataNotice).toContain('.git/hooks, .git/config')

      const configNotice = await runDenialNotice('config')
      expect(configNotice).not.toContain('AGENTS.md')
      expect(configNotice).toContain('repository Git metadata and config writes permitted')
      expect(configNotice).toContain('.git/hooks')
      expect(configNotice).not.toContain('.git/hooks, .git/config')
    })
  })

  describe('MXC Git filesystem plan', () => {
    it('user starts a repository when .git is missing, then only config access permits initialization', async () => {
      const root = await realpath(await createTemporaryWorkspace('mico-mxc-git-init-'))
      const git = join(root, '.git')
      const entries = await readdir(root, { withFileTypes: true })
      const config = { readOnly: false, gitWriteAccess: 'config' } as const
      const locked = { access: 'denied', readonlyPaths: [], deniedPaths: [git] }
      expect(resolveMxcGitFilesystemPlan(root, entries, new Set(), config)).toEqual({
        access: 'config',
        readonlyPaths: [],
        deniedPaths: []
      })
      expect(
        resolveMxcGitFilesystemPlan(root, entries, new Set(), {
          readOnly: false,
          gitWriteAccess: 'metadata',
          mxcReadGitMetadata: true
        })
      ).toEqual(locked)
      expect(
        resolveMxcGitFilesystemPlan(root, entries, new Set(), {
          ...config,
          readOnly: true
        })
      ).toEqual(locked)
      expect(
        resolveMxcGitFilesystemPlan(root, entries, new Set([join(git, 'config')]), config)
      ).toEqual(locked)
    })

    it('user stages files when .git exists, then config and attributes stay readable while hooks stay blocked', async () => {
      const root = await realpath(await createTemporaryWorkspace('mico-mxc-git-plan-'))
      const git = join(root, '.git')
      await mkdir(git)
      const entries = await readdir(root, { withFileTypes: true })
      const metadata = { readOnly: false, gitWriteAccess: 'metadata' } as const
      expect(resolveMxcGitFilesystemPlan(root, entries, new Set(), metadata)).toEqual({
        access: 'metadata',
        readonlyPaths: [
          join(git, 'config'),
          join(git, 'config.worktree'),
          join(git, 'info', 'attributes')
        ],
        deniedPaths: [join(git, 'hooks'), join(git, 'config.lock')]
      })
      expect(
        resolveMxcGitFilesystemPlan(root, entries, new Set(), {
          readOnly: false,
          gitWriteAccess: 'config'
        })
      ).toEqual({
        access: 'config',
        readonlyPaths: [],
        deniedPaths: [join(git, 'hooks')]
      })
      expect(
        resolveMxcGitFilesystemPlan(root, entries, new Set(), {
          readOnly: true,
          gitWriteAccess: 'config',
          mxcReadGitMetadata: true
        })
      ).toEqual({
        access: 'read-only',
        readonlyPaths: [git],
        deniedPaths: []
      })

      const blocked = new Set([join(git, 'config')])
      const locked = { access: 'denied', readonlyPaths: [], deniedPaths: [git] }
      expect(resolveMxcGitFilesystemPlan(root, entries, blocked, metadata)).toEqual(locked)
      expect(
        resolveMxcGitFilesystemPlan(root, entries, blocked, {
          readOnly: true,
          gitInspection: 'status'
        })
      ).toEqual(locked)
      const other = await createTemporaryWorkspace('mico-mxc-git-other-')
      await symlink(other, join(git, 'info'), 'junction')
      expect(resolveMxcGitFilesystemPlan(root, entries, new Set(), metadata)).toEqual(locked)
    })

    it('user grants Git access when .git is a worktree pointer or junction, then MXC keeps it blocked', async () => {
      const other = await createTemporaryWorkspace('mico-mxc-git-main-')
      for (const kind of ['pointer', 'junction']) {
        const root = await realpath(await createTemporaryWorkspace('mico-mxc-git-link-'))
        const git = join(root, '.git')
        if (kind === 'pointer') await writeFile(git, 'gitdir: ../other/.git/worktrees/wt\n')
        else await symlink(other, git, 'junction')
        const entries = await readdir(root, { withFileTypes: true })
        expect(
          resolveMxcGitFilesystemPlan(root, entries, new Set(), {
            readOnly: false,
            gitWriteAccess: 'config',
            mxcReadGitMetadata: true
          })
        ).toEqual({ access: 'denied', readonlyPaths: [], deniedPaths: [git] })
      }
    })
  })

  describe('createWorktreeWorkerBashOperations strips gitWriteAccess', () => {
    it('user passes gitWriteAccess to a worktree worker when running Bash, then the worker strips the grant and keeps .git locked', async () => {
      const repo = await createTemporaryWorkspace('mico-wt-strip-git-')
      await initTempGitRepo(repo)
      const canonicalRepo = await realpath(repo)
      const captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> =
        []

      const workerOps = createWorktreeWorkerBashOperations(repo, {
        sandbox: 'seatbelt',
        spawnProcess: createImmediateSpawner(captured)
      })

      await workerOps.exec(
        'git commit --allow-empty -m test',
        repo,
        makeExecOptions({ gitWriteAccess: 'metadata' }).options
      )
      await workerOps.exec(
        'git config --local user.name evil',
        repo,
        makeExecOptions({ gitWriteAccess: 'config' }).options
      )

      const dotGit = join(canonicalRepo, '.git')
      expect(captured[0]?.command).toBe(MACOS_SANDBOX_EXEC)
      expect(captured[0]?.args[1]).not.toContain(
        `(allow file-write*\n  (subpath ${JSON.stringify(dotGit)})\n)`
      )
      expect(captured[1]?.command).toBe(MACOS_SANDBOX_EXEC)
      expect(captured[1]?.args[1]).not.toContain(
        `(allow file-write*\n  (subpath ${JSON.stringify(dotGit)})\n)`
      )
      expect(captured[1]?.options.env?.GIT_TEMPLATE_DIR).toBeUndefined()
    })
  })

  describe.runIf(isSeatbeltAvailable())('live macOS Seatbelt scoped Git enforcement', () => {
    it('user runs Git commands in live Seatbelt when gitWriteAccess varies, then permitted writes succeed and protected paths fail', async () => {
      const repo = await createTemporaryWorkspace('mico-seatbelt-git-live-')
      await initTempGitRepo(repo)
      await mkdir(join(repo, '.git', 'hooks'), { recursive: true })
      await mkdir(join(repo, '.husky'), { recursive: true })
      await writeFile(join(repo, 'a.txt'), 'hello\n')

      const ops = createLocalBashOperations({
        sandbox: 'seatbelt',
        denyNetwork: true
      })

      // 1. Default (`gitWriteAccess` omitted): `git add` / `git commit` fail.
      const defaultAdd = await ops.exec('git add a.txt', repo, makeExecOptions().options)
      expect(defaultAdd.exitCode).not.toBe(0)

      // 2. `gitWriteAccess: 'metadata'`: add, commit, multiline commit, stash, tag succeed.
      const metaAddCommit = await ops.exec(
        'git add a.txt && git commit -m "init"',
        repo,
        makeExecOptions({ gitWriteAccess: 'metadata' }).options
      )
      expect(metaAddCommit.exitCode).toBe(0)

      await writeFile(join(repo, 'a.txt'), 'hello v2\n')
      const metaMultiline = await ops.exec(
        `git add a.txt && git commit -m "$(cat <<'EOF'\nmulti\nline\nEOF\n)"`,
        repo,
        makeExecOptions({ gitWriteAccess: 'metadata' }).options
      )
      expect(metaMultiline.exitCode).toBe(0)

      await writeFile(join(repo, 'a.txt'), 'stashed edit\n')
      const metaStash = await ops.exec(
        'git stash push -m "wip"',
        repo,
        makeExecOptions({ gitWriteAccess: 'metadata' }).options
      )
      expect(metaStash.exitCode).toBe(0)

      const metaTag = await ops.exec(
        'git tag v1',
        repo,
        makeExecOptions({ gitWriteAccess: 'metadata' }).options
      )
      expect(metaTag.exitCode).toBe(0)

      // Protected paths and unlink/rename bypasses remain blocked under `metadata`.
      const metaBlockedCommands = [
        'echo evil > .git/hooks/pre-commit',
        'echo evil >> .git/config',
        'mv .git .git.bak',
        'mv .git/hooks .git/hooks.bak',
        'echo evil > .env',
        'echo evil > .husky/pre-commit'
      ]
      for (const cmd of metaBlockedCommands) {
        const res = await ops.exec(
          cmd,
          repo,
          makeExecOptions({ gitWriteAccess: 'metadata' }).options
        )
        expect(res.exitCode, `expected metadata sandbox to block: ${cmd}`).not.toBe(0)
      }

      // 3. `gitWriteAccess: 'config'`: git config, branch creation/deletion succeed, while hooks & mv .git fail.
      const cfgSet = await ops.exec(
        'git config --local user.name "Updated"',
        repo,
        makeExecOptions({ gitWriteAccess: 'config' }).options
      )
      expect(cfgSet.exitCode).toBe(0)
      expect(await readFile(join(repo, '.git', 'config'), 'utf8')).toContain('Updated')

      const cfgBranch = await ops.exec(
        'git checkout -b feat && git checkout main && git branch -d feat',
        repo,
        makeExecOptions({ gitWriteAccess: 'config' }).options
      )
      expect(cfgBranch.exitCode).toBe(0)

      for (const cmd of ['echo evil > .git/hooks/pre-commit', 'mv .git .git.bak']) {
        const res = await ops.exec(cmd, repo, makeExecOptions({ gitWriteAccess: 'config' }).options)
        expect(res.exitCode, `expected config sandbox to block: ${cmd}`).not.toBe(0)
      }

      // 4. `git init` in an empty directory succeeds under `config` (with GIT_TEMPLATE_DIR="").
      const emptyRepo = await createTemporaryWorkspace('mico-seatbelt-git-init-')
      const initResult = await ops.exec(
        'git init --quiet',
        emptyRepo,
        makeExecOptions({ gitWriteAccess: 'config' }).options
      )
      expect(initResult.exitCode).toBe(0)
      expect(await readFile(join(emptyRepo, '.git', 'HEAD'), 'utf8')).toContain('ref:')

      // 5. Real linked git worktree: default blocks add, `metadata` allows add & commit, while main hooks, main config, and `rm .git` fail.
      const wtParent = await createTemporaryWorkspace('mico-seatbelt-git-wt-live-')
      const linkedWt = join(wtParent, 'linked-wt')
      await runGit('git', ['worktree', 'add', '-b', 'wt-branch', linkedWt], {
        cwd: repo,
        env: buildHardenedGitEnv()
      })
      await writeFile(join(linkedWt, 'wt.txt'), 'worktree change\n')

      const wtDefaultAdd = await ops.exec('git add wt.txt', linkedWt, makeExecOptions().options)
      expect(wtDefaultAdd.exitCode).not.toBe(0)

      const wtCommit = await ops.exec(
        'git add wt.txt && git commit -m "wt commit"',
        linkedWt,
        makeExecOptions({ gitWriteAccess: 'metadata' }).options
      )
      expect(wtCommit.exitCode).toBe(0)

      const mainHooksFile = join(await realpath(repo), '.git', 'hooks', 'pre-commit')
      const mainConfigFile = join(await realpath(repo), '.git', 'config')
      for (const cmd of [
        `echo evil > ${JSON.stringify(mainHooksFile)}`,
        `echo evil >> ${JSON.stringify(mainConfigFile)}`,
        'rm .git'
      ]) {
        const res = await ops.exec(
          cmd,
          linkedWt,
          makeExecOptions({ gitWriteAccess: 'metadata' }).options
        )
        expect(res.exitCode, `expected worktree metadata sandbox to block: ${cmd}`).not.toBe(0)
      }

      // 6. `sandboxMode: 'read-only'` blocks git add/commit even with `gitWriteAccess: 'config'`.
      const readOnlyOps = createLocalBashOperations({
        sandbox: 'seatbelt',
        sandboxMode: 'read-only',
        denyNetwork: true
      })
      await writeFile(join(repo, 'ro.txt'), 'readonly\n')
      const roAdd = await readOnlyOps.exec(
        'git add ro.txt && git commit -m "should fail"',
        repo,
        makeExecOptions({ gitWriteAccess: 'config' }).options
      )
      expect(roAdd.exitCode).not.toBe(0)
    })
  })
})
