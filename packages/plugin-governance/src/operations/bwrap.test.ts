import { access, lstat, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import {
  BWRAP_EGRESS_SOCKET_ENV_VAR,
  BWRAP_EGRESS_SOCKET_PATH,
  buildBwrapArgs,
  buildBwrapInvocation,
  clearBwrapProtectedPathsCache
} from './bwrap'
import type { ShellConfig } from '@mico/coding-agent/primitives'

const TEST_SHELL: ShellConfig = { executable: '/bin/sh', arguments: ['-c'] }

function findBindMountIndex(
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

function findTmpfsIndex(args: readonly string[], target: string): number {
  for (let i = 0; i + 1 < args.length; i += 1) {
    if (args[i] === '--tmpfs' && args[i + 1] === target) {
      return i
    }
  }
  return -1
}

function measureOptionArgvBytes(args: readonly string[]): number {
  const separator = args.indexOf('--')
  const optionArgs = separator >= 0 ? args.slice(0, separator) : args
  let total = 0
  for (const arg of optionArgs) {
    total += Buffer.byteLength(arg) + 1
  }
  return total
}

describe('Linux bwrap sandbox hardening', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user builds bwrap args when protected or denied files are nested, then strict ancestors are bind-pinned top-down before child mounts', async () => {
    const cwd = await createTemporaryWorkspace('mico-bwrap-ancestors-')
    const canonicalCwd = await realpath(cwd)
    await mkdir(join(cwd, 'packages', 'app', '.cargo'), { recursive: true })
    await mkdir(join(cwd, 'secrets', 'nested'), { recursive: true })
    await mkdir(join(cwd, 'vault', 'keys'), { recursive: true })
    await writeFile(join(cwd, 'packages', 'app', '.env.local'), 'SECRET=1\n')
    await writeFile(join(cwd, 'packages', 'app', '.cargo', 'config.toml'), '[build]\n')
    await writeFile(join(cwd, 'secrets', 'nested', 'prod.env'), 'PROD=1\n')

    const deniedFile = join(canonicalCwd, 'secrets', 'nested', 'prod.env')
    const deniedDir = join(canonicalCwd, 'vault', 'keys')
    const args = buildBwrapArgs(cwd, TEST_SHELL, 'echo ok', [deniedFile, deniedDir], {
      denyHostCredentialReads: false
    })

    // Core bwrap namespace and capability hardening flags remain intact.
    expect(args).toContain('--unshare-pid')
    expect(args).toContain('--proc')
    expect(args).toContain('--unshare-ipc')
    expect(args).toContain('--unshare-uts')
    expect(args).toContain('--new-session')
    expect(args).toContain('--cap-drop')
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL')
    expect(args).toContain('--die-with-parent')

    // Ancestor directories strictly inside canonicalCwd are pinned with writable `--bind`
    // in top-down order strictly before their protected `--ro-bind` or denied child mounts.
    const pkgPin = findBindMountIndex(
      args,
      '--bind',
      join(canonicalCwd, 'packages'),
      join(canonicalCwd, 'packages')
    )
    const appPin = findBindMountIndex(
      args,
      '--bind',
      join(canonicalCwd, 'packages', 'app'),
      join(canonicalCwd, 'packages', 'app')
    )
    const cargoPin = findBindMountIndex(
      args,
      '--bind',
      join(canonicalCwd, 'packages', 'app', '.cargo'),
      join(canonicalCwd, 'packages', 'app', '.cargo')
    )
    const envMount = findBindMountIndex(
      args,
      '--ro-bind',
      join(canonicalCwd, 'packages', 'app', '.env.local'),
      join(canonicalCwd, 'packages', 'app', '.env.local')
    )
    const cargoConfigMount = findBindMountIndex(
      args,
      '--ro-bind',
      join(canonicalCwd, 'packages', 'app', '.cargo', 'config.toml'),
      join(canonicalCwd, 'packages', 'app', '.cargo', 'config.toml')
    )
    expect(pkgPin).toBeGreaterThan(-1)
    expect(appPin).toBeGreaterThan(pkgPin)
    expect(cargoPin).toBeGreaterThan(appPin)
    expect(envMount).toBeGreaterThan(appPin)
    expect(cargoConfigMount).toBeGreaterThan(cargoPin)

    // Denied-read nested files and directories also pin strict ancestors before masking.
    const secretsPin = findBindMountIndex(
      args,
      '--bind',
      join(canonicalCwd, 'secrets'),
      join(canonicalCwd, 'secrets')
    )
    const secretsNestedPin = findBindMountIndex(
      args,
      '--bind',
      join(canonicalCwd, 'secrets', 'nested'),
      join(canonicalCwd, 'secrets', 'nested')
    )
    const deniedFileMask = findBindMountIndex(args, '--ro-bind', '/dev/null', deniedFile)
    expect(secretsPin).toBeGreaterThan(-1)
    expect(secretsNestedPin).toBeGreaterThan(secretsPin)
    expect(deniedFileMask).toBeGreaterThan(secretsNestedPin)

    const vaultPin = findBindMountIndex(
      args,
      '--bind',
      join(canonicalCwd, 'vault'),
      join(canonicalCwd, 'vault')
    )
    const deniedDirTmpfs = findTmpfsIndex(args, deniedDir)
    expect(vaultPin).toBeGreaterThan(-1)
    expect(deniedDirTmpfs).toBeGreaterThan(vaultPin)
    // A directory masked by `--tmpfs` must not also get a redundant writable `--bind` pin.
    expect(findBindMountIndex(args, '--bind', deniedDir, deniedDir)).toBe(-1)

    // canonicalCwd itself appears only once as the workspace root `--bind`.
    let cwdBindCount = 0
    for (let i = 0; i + 2 < args.length; i += 1) {
      if (args[i] === '--bind' && args[i + 1] === canonicalCwd && args[i + 2] === canonicalCwd) {
        cwdBindCount += 1
      }
    }
    expect(cwdBindCount).toBe(1)
  })

  it('user builds bwrap args on a deep repo when argv cap is tight, then core flags denied paths and Tier-0 locks stay in budget', async () => {
    const cwd = await createTemporaryWorkspace('mico-bwrap-argv-cap-')
    const canonicalCwd = await realpath(cwd)
    await writeFile(join(cwd, '.gitconfig'), '[user]\nname = test\n')
    const deniedSecret = join(canonicalCwd, 'top-secret.db')
    await writeFile(deniedSecret, 'secret\n')

    for (let i = 0; i < 40; i += 1) {
      const dir = join(cwd, 'apps', `service-${String(i).padStart(2, '0')}`, 'config')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, '.env.local'), `SVC=${i}\n`)
    }

    const tightBudgetBytes = 2_400
    const args = buildBwrapArgs(cwd, TEST_SHELL, 'echo bounded', [deniedSecret], {
      denyHostCredentialReads: false,
      maskMissingProtectedFiles: false,
      maxArgvBytes: tightBudgetBytes,
      denyNetwork: true
    })

    // Option argv stays strictly within the configured byte budget and never drops core security flags.
    expect(measureOptionArgvBytes(args)).toBeLessThanOrEqual(tightBudgetBytes)
    expect(args).toContain('--unshare-pid')
    expect(args).toContain('--unshare-ipc')
    expect(args).toContain('--unshare-uts')
    expect(args).toContain('--new-session')
    expect(args).toContain('--cap-drop')
    expect(args).toContain('--die-with-parent')
    expect(args).toContain('--unshare-net')

    // Denied-read target and top-level Tier-0 root protections are never starved by deep nested files.
    expect(findBindMountIndex(args, '--ro-bind', '/dev/null', deniedSecret)).toBeGreaterThan(-1)
    expect(
      findBindMountIndex(
        args,
        '--ro-bind',
        join(canonicalCwd, '.gitconfig'),
        join(canonicalCwd, '.gitconfig')
      )
    ).toBeGreaterThan(-1)

    // Every nested `.env.local` that did fit also has its ancestor pinned before the child mount.
    const nestedEnvMounts: Array<{ index: number; target: string }> = []
    for (let i = 0; i + 2 < args.length; i += 1) {
      if (
        args[i] === '--ro-bind' &&
        args[i + 1] === args[i + 2] &&
        args[i + 1].endsWith('.env.local')
      ) {
        nestedEnvMounts.push({ index: i, target: args[i + 1] })
      }
    }
    expect(nestedEnvMounts.length).toBeGreaterThan(0)
    expect(nestedEnvMounts.length).toBeLessThan(40)
    for (const mount of nestedEnvMounts) {
      const parentDir = join(mount.target, '..')
      const parentPin = findBindMountIndex(args, '--bind', parentDir, parentDir)
      expect(parentPin).toBeGreaterThan(-1)
      expect(parentPin).toBeLessThan(mount.index)
    }
  })

  it('user builds bwrap invocation in read-only and allowlist-proxy modes when mounting UDS, then cwd bind is omitted and socket mounts', async () => {
    const cwd = await createTemporaryWorkspace('mico-bwrap-ro-proxy-')
    const canonicalCwd = await realpath(cwd)
    const deniedFile = join(canonicalCwd, 'providers.db')
    await writeFile(deniedFile, 'db\n')
    const socketPath = join(canonicalCwd, 'egress.sock')

    const invocation = buildBwrapInvocation(cwd, TEST_SHELL, 'echo ro-proxy', [deniedFile], {
      sandboxMode: 'read-only',
      networkPolicy: 'allowlist-proxy',
      egressProxy: { unixSocketPath: socketPath },
      denyHostCredentialReads: false
    })

    // Writable `--bind canonicalCwd canonicalCwd` is omitted in read-only mode.
    expect(findBindMountIndex(invocation.args, '--bind', canonicalCwd, canonicalCwd)).toBe(-1)
    // Denied-read files are still masked in read-only mode.
    expect(
      findBindMountIndex(invocation.args, '--ro-bind', '/dev/null', deniedFile)
    ).toBeGreaterThan(-1)
    // Network namespace stays isolated while the host UDS egress proxy is mounted at `/run/mico-egress.sock`.
    expect(invocation.args).toContain('--unshare-net')
    expect(
      findBindMountIndex(invocation.args, '--bind', socketPath, BWRAP_EGRESS_SOCKET_PATH)
    ).toBeGreaterThan(-1)
    expect(invocation.env).toEqual({
      [BWRAP_EGRESS_SOCKET_ENV_VAR]: BWRAP_EGRESS_SOCKET_PATH,
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1'
    })
  })

  it('user runs bwrap cleanup when stubs symlinks and non-empty files exist, then only 0-byte materialized stubs are removed idempotently', async () => {
    const cwd = await createTemporaryWorkspace('mico-bwrap-stub-cleanup-')
    const canonicalCwd = await realpath(cwd)
    const danglingSymlink = join(cwd, '.npmrc')
    await symlink(join(cwd, 'missing-target.txt'), danglingSymlink)
    const existingEnv = join(cwd, '.env')
    await writeFile(existingEnv, 'KEEP=1\n')

    const invocation = buildBwrapInvocation(cwd, TEST_SHELL, 'echo ok', undefined, {
      denyHostCredentialReads: false
    })

    // Dangling symlink `.npmrc` must not be treated as a missing stub target.
    expect(
      findBindMountIndex(invocation.args, '--ro-bind', '/dev/null', join(canonicalCwd, '.npmrc'))
    ).toBe(-1)

    // Simulate bwrap materializing 0-byte stub mountpoints for missing `.envrc` and `.yarnrc`,
    // plus a non-empty file that unexpectedly appeared at `.gitconfig`.
    const stubEnvrc = join(cwd, '.envrc')
    const stubYarnrc = join(cwd, '.yarnrc')
    const nonEmptyGitconfig = join(cwd, '.gitconfig')
    await writeFile(stubEnvrc, '')
    await writeFile(stubYarnrc, '')
    await writeFile(nonEmptyGitconfig, '[user]\nname = test\n')

    invocation.cleanup()
    // Repeated cleanup is idempotent and never throws.
    invocation.cleanup()

    await expect(access(stubEnvrc)).rejects.toThrow('ENOENT')
    await expect(access(stubYarnrc)).rejects.toThrow('ENOENT')
    expect(await readFile(nonEmptyGitconfig, 'utf8')).toBe('[user]\nname = test\n')
    expect(await readFile(existingEnv, 'utf8')).toBe('KEEP=1\n')
    expect((await lstat(danglingSymlink)).isSymbolicLink()).toBe(true)
  })

  it('user cleans up bwrap stubs when empty user files exist, then user files stay intact', async () => {
    clearBwrapProtectedPathsCache()
    const cwd = await createTemporaryWorkspace('mico-bwrap-cache-zero-')
    const canonicalCwd = await realpath(cwd)
    const emptyUserEnv = join(cwd, '.env')
    await writeFile(emptyUserEnv, '')
    await mkdir(join(cwd, 'packages', 'web'), { recursive: true })

    const first = buildBwrapInvocation(cwd, TEST_SHELL, 'echo first', undefined, {
      denyHostCredentialReads: false
    })
    // Pre-existing 0-byte `.env` must be `--ro-bind` protected directly, never `/dev/null` stubbed or deleted on cleanup.
    expect(
      findBindMountIndex(
        first.args,
        '--ro-bind',
        join(canonicalCwd, '.env'),
        join(canonicalCwd, '.env')
      )
    ).toBeGreaterThan(-1)
    expect(
      findBindMountIndex(first.args, '--ro-bind', '/dev/null', join(canonicalCwd, '.env'))
    ).toBe(-1)
    first.cleanup()
    expect((await lstat(emptyUserEnv)).isFile()).toBe(true)

    // After cleanup clears pending stubs, a newly created 0-byte file at `.envrc` survives repeat cleanup.
    const laterEmptyEnvrc = join(cwd, '.envrc')
    await writeFile(laterEmptyEnvrc, '')
    first.cleanup()
    expect((await lstat(laterEmptyEnvrc)).isFile()).toBe(true)

    // Creating a new nested `.env.local` updates `packages/web` directory stamp and invalidates `protectedScanCache`.
    const nestedEnvLocal = join(canonicalCwd, 'packages', 'web', '.env.local')
    await writeFile(nestedEnvLocal, 'WEB_SECRET=1\n')
    const secondArgs = buildBwrapArgs(cwd, TEST_SHELL, 'echo second', undefined, {
      denyHostCredentialReads: false
    })
    expect(
      findBindMountIndex(secondArgs, '--ro-bind', nestedEnvLocal, nestedEnvLocal)
    ).toBeGreaterThan(-1)
  })
})
