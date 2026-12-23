import { ChildProcess, type SpawnOptions } from 'node:child_process'
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { createLocalBashOperations, resolveActiveBashSandbox } from './bash'
import { buildBwrapArgs, isBwrapAvailable, LINUX_BWRAP_EXEC } from './bwrap'
import {
  buildSeatbeltProfile,
  isSeatbeltAvailable,
  MACOS_SANDBOX_EXEC,
  resolveDefaultDeniedHostReadPaths
} from './seatbelt'

function createFakeChildProcess() {
  const child = new ChildProcess()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.defineProperty(child, 'stdout', { value: stdout, configurable: true })
  Object.defineProperty(child, 'stderr', { value: stderr, configurable: true })
  Object.defineProperty(child, 'pid', { value: 4242, configurable: true })
  return { child, stdout, stderr }
}

describe('local bash sandbox operations', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user omits denyNetwork when building sandbox profiles, then network access stays permitted by default', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-net-default-')

    const defaultProfile = buildSeatbeltProfile(cwd)
    const explicitFalseProfile = buildSeatbeltProfile(cwd, { denyNetwork: false })
    expect(defaultProfile).not.toContain('(deny network*)')
    expect(explicitFalseProfile).not.toContain('(deny network*)')

    const shell = { executable: '/bin/sh', arguments: ['-c'] }
    const defaultBwrap = buildBwrapArgs(cwd, shell, 'echo ok')
    const explicitFalseBwrap = buildBwrapArgs(cwd, shell, 'echo ok', undefined, {
      denyNetwork: false
    })
    expect(defaultBwrap).not.toContain('--unshare-net')
    expect(explicitFalseBwrap).not.toContain('--unshare-net')
  })

  it('user enables denyNetwork when building Seatbelt or bwrap specs, then OS network isolation rules are appended', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-net-deny-')
    const deniedFile = join(cwd, 'secret.db')
    await writeFile(deniedFile, 'secret')

    const profile = buildSeatbeltProfile(cwd, {
      deniedReadPaths: [deniedFile],
      denyNetwork: true
    })
    expect(profile).toContain('(deny file-read*')
    expect(profile).toContain('(deny network*)')

    const shell = { executable: '/bin/sh', arguments: ['-c'] }
    const bwrapArgs = buildBwrapArgs(cwd, shell, 'echo isolated', [deniedFile], {
      denyNetwork: true
    })
    const separatorIndex = bwrapArgs.indexOf('--')
    const unshareNetIndex = bwrapArgs.indexOf('--unshare-net')
    expect(unshareNetIndex).toBeGreaterThan(-1)
    expect(unshareNetIndex).toBeLessThan(separatorIndex)
    expect(bwrapArgs.slice(separatorIndex)).toEqual(['--', '/bin/sh', '-c', 'echo isolated'])
  })

  it('user passes denyNetwork to createLocalBashOperations when spawning sandboxed Bash, then runner receives network flags', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-ops-net-')
    await mkdir(join(cwd, '.git'), { recursive: true })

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

    const seatbeltOps = createLocalBashOperations({
      sandbox: 'seatbelt',
      denyNetwork: true,
      spawnProcess: spawnImmediateOk
    })
    await seatbeltOps.exec('echo isolated', cwd, {
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      onStdout: () => {},
      onStderr: () => {}
    })

    const bwrapOps = createLocalBashOperations({
      sandbox: 'bwrap',
      denyNetwork: true,
      spawnProcess: spawnImmediateOk
    })
    await bwrapOps.exec('echo isolated', cwd, {
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      onStdout: () => {},
      onStderr: () => {}
    })

    expect(captured[0]?.command).toBe(MACOS_SANDBOX_EXEC)
    expect(captured[0]?.args[0]).toBe('-p')
    expect(captured[0]?.args[1]).toContain('(deny network*)')

    expect(captured[1]?.command).toBe(LINUX_BWRAP_EXEC)
    expect(captured[1]?.args).toContain('--unshare-net')
    expect(captured[1]?.args.indexOf('--unshare-net')).toBeLessThan(
      captured[1]?.args.indexOf('--') ?? -1
    )
  })

  it('user queries resolveActiveBashSandbox when inspecting sandbox enforcement, then actual runtime availability is reported', () => {
    expect(resolveActiveBashSandbox('none')).toBe('none')
    expect(resolveActiveBashSandbox('none', true)).toBe('none')
    expect(resolveActiveBashSandbox('seatbelt', true)).toBe('seatbelt')
    expect(resolveActiveBashSandbox('bwrap', true)).toBe('bwrap')

    const expectedSeatbelt = isSeatbeltAvailable() ? 'seatbelt' : 'none'
    const expectedBwrap = isBwrapAvailable() ? 'bwrap' : 'none'
    const expectedAuto =
      process.platform === 'darwin'
        ? expectedSeatbelt
        : process.platform === 'linux'
          ? expectedBwrap
          : 'none'

    expect(resolveActiveBashSandbox('seatbelt')).toBe(expectedSeatbelt)
    expect(resolveActiveBashSandbox('bwrap')).toBe(expectedBwrap)
    expect(resolveActiveBashSandbox('auto')).toBe(expectedAuto)
  })

  it.runIf(isSeatbeltAvailable())(
    'user enables denyNetwork in live Seatbelt when running Bash, then socket binding is denied while local commands succeed',
    async () => {
      const cwd = await createTemporaryWorkspace('mico-seatbelt-net-live-')
      const bindSocketScript = [
        "const net = require('node:net');",
        'const srv = net.createServer();',
        "srv.on('error', (err) => { console.error(err.code || err.message); process.exit(2); });",
        "srv.listen(0, '127.0.0.1', () => { srv.close(() => process.exit(0)); });"
      ].join(' ')
      const command = `node -e ${JSON.stringify(bindSocketScript)}`

      const isolatedOps = createLocalBashOperations({
        sandbox: 'seatbelt',
        denyNetwork: true
      })
      const isolatedStderr: string[] = []
      const blockedResult = await isolatedOps.exec(command, cwd, {
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        onStdout: () => {},
        onStderr: (chunk) => isolatedStderr.push(chunk)
      })
      expect(blockedResult.exitCode).not.toBe(0)
      expect(isolatedStderr.join('')).toMatch(/EPERM|Operation not permitted/i)

      const localStdout: string[] = []
      const localResult = await isolatedOps.exec('echo local-ok', cwd, {
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        onStdout: (chunk) => localStdout.push(chunk),
        onStderr: () => {}
      })
      expect(localResult.exitCode).toBe(0)
      expect(localStdout.join('').trim()).toBe('local-ok')

      const defaultOps = createLocalBashOperations({
        sandbox: 'seatbelt',
        denyNetwork: false
      })
      const allowedResult = await defaultOps.exec(command, cwd, {
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        onStdout: () => {},
        onStderr: () => {}
      })
      expect(allowedResult.exitCode).toBe(0)
    }
  )

  it('user builds default sandbox profiles when host credential protection is default or disabled, then standard host paths toggle cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-host-creds-')
    const customHostPaths = resolveDefaultDeniedHostReadPaths('/Users/example')
    expect(customHostPaths).toEqual([
      join('/Users/example', '.ssh'),
      join('/Users/example', '.aws'),
      join('/Users/example', '.gnupg'),
      join('/Users/example', '.kube'),
      join('/Users/example', '.netrc'),
      join('/Users/example', '.pypirc'),
      join('/Users/example', '.config', 'gh'),
      join('/Users/example', '.docker', 'config.json')
    ])

    const defaultProfile = buildSeatbeltProfile(cwd)
    expect(defaultProfile).toContain('(deny file-read*')
    expect(defaultProfile).toContain('(deny file-write-unlink')
    expect(defaultProfile).toContain('.ssh')
    expect(defaultProfile).toContain('.aws')
    expect(defaultProfile).toContain('package.json')
    expect(defaultProfile).toContain('Makefile')
    expect(defaultProfile).toContain('/skills"')

    const optedOutProfile = buildSeatbeltProfile(cwd, { denyHostCredentialReads: false })
    expect(optedOutProfile).not.toContain('(deny file-read*')
    expect(optedOutProfile).not.toContain('(deny file-write-unlink')
  })

  it('user builds bwrap args when nested protected files and missing stubs exist, then hardening flags and bounded scan apply', async () => {
    const cwd = await createTemporaryWorkspace('mico-bwrap-hardened-')
    const canonicalCwd = await realpath(cwd)
    await mkdir(join(cwd, 'packages', 'app', '.cargo'), { recursive: true })
    await mkdir(join(cwd, 'node_modules', 'dep'), { recursive: true })
    await mkdir(join(cwd, 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, 'package.json'), '{"name":"root"}\n')
    await writeFile(join(cwd, 'packages', 'app', '.env.local'), 'SECRET=1\n')
    await writeFile(join(cwd, 'packages', 'app', '.yarnrc.cjs'), 'module.exports = {}\n')
    await writeFile(join(cwd, 'packages', 'app', '.cargo', 'config.toml'), '[build]\n')
    await writeFile(join(cwd, 'node_modules', 'dep', '.env'), 'IGNORED=1\n')

    const shell = { executable: '/bin/sh', arguments: ['-c'] }
    const args = buildBwrapArgs(cwd, shell, 'echo ok', undefined, {
      denyHostCredentialReads: false
    })

    expect(args).toContain('--new-session')
    expect(args).toContain('--cap-drop')
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL')
    expect(args).toContain('--unshare-ipc')
    expect(args).toContain('--unshare-uts')

    // Existing root & nested protected paths are read-only bound.
    expect(args).toContain(join(canonicalCwd, 'package.json'))
    expect(args).toContain(join(canonicalCwd, 'skills'))
    expect(args).toContain(join(canonicalCwd, 'packages', 'app', '.env.local'))
    expect(args).toContain(join(canonicalCwd, 'packages', 'app', '.yarnrc.cjs'))
    expect(args).toContain(join(canonicalCwd, 'packages', 'app', '.cargo', 'config.toml'))
    // node_modules is skipped by bounded nested scan.
    expect(args).not.toContain(join(canonicalCwd, 'node_modules', 'dep', '.env'))

    // Non-existent top-level protected files are stub-masked with `/dev/null`.
    const missingEnvrc = join(canonicalCwd, '.envrc')
    const envrcIdx = args.indexOf(missingEnvrc)
    expect(envrcIdx).toBeGreaterThan(1)
    expect(args[envrcIdx - 2]).toBe('--ro-bind')
    expect(args[envrcIdx - 1]).toBe('/dev/null')
  })

  it('user runs bwrap operations when mountpoint stubs materialize on disk, then empty stubs are cleaned up after exit', async () => {
    const cwd = await createTemporaryWorkspace('mico-bwrap-cleanup-')
    const stubFile = join(cwd, '.envrc')

    const ops = createLocalBashOperations({
      sandbox: 'bwrap',
      denyHostCredentialReads: false,
      spawnProcess: () => {
        const { child, stdout, stderr } = createFakeChildProcess()
        // Simulate bwrap materializing a 0-byte mountpoint file in cwd before exiting.
        void writeFile(stubFile, '').then(() => {
          stdout.end()
          stderr.end()
          Object.defineProperty(child, 'exitCode', { value: 0, configurable: true })
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        })
        return child
      }
    })

    const result = await ops.exec('echo ok', cwd, {
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      onStdout: () => {},
      onStderr: () => {}
    })
    expect(result.exitCode).toBe(0)
    await expect(access(stubFile)).rejects.toThrow('ENOENT')
  })

  it.runIf(isSeatbeltAvailable())(
    'user attempts mv rename bypass or APFS case-variant writes in live Seatbelt, then OS blocks all while normal writes succeed',
    async () => {
      const cwd = await createTemporaryWorkspace('mico-seatbelt-hardened-live-')
      await mkdir(join(cwd, 'secrets'), { recursive: true })
      await mkdir(join(cwd, 'skills', 'demo'), { recursive: true })
      await writeFile(join(cwd, '.env'), 'TOP_SECRET=1\n')
      await writeFile(join(cwd, 'secrets', 'prod.env'), 'PROD_SECRET=2\n')
      await writeFile(join(cwd, 'package.json'), '{"name":"safe"}\n')
      await writeFile(join(cwd, 'Makefile'), 'all:\n\t@true\n')
      await writeFile(join(cwd, 'allowed.txt'), 'removable\n')

      const ops = createLocalBashOperations({
        sandbox: 'seatbelt',
        deniedReadPaths: [join(cwd, '.env'), join(cwd, 'secrets', 'prod.env')]
      })
      const execOpts = {
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        onStdout: () => {},
        onStderr: () => {}
      }

      // Move-blocking: neither direct mv nor ancestor dir rename can expose denied reads.
      const mvDirect = await ops.exec('mv .env moved.txt && cat moved.txt', cwd, execOpts)
      expect(mvDirect.exitCode).not.toBe(0)
      expect(await readFile(join(cwd, '.env'), 'utf8')).toBe('TOP_SECRET=1\n')

      const mvParent = await ops.exec('mv secrets s2 && cat s2/prod.env', cwd, execOpts)
      expect(mvParent.exitCode).not.toBe(0)
      expect(await readFile(join(cwd, 'secrets', 'prod.env'), 'utf8')).toBe('PROD_SECRET=2\n')

      // Unified protected baseline & APFS case-insensitive blocking.
      const lowerAgents = await ops.exec('echo evil > agents.md', cwd, execOpts)
      expect(lowerAgents.exitCode).not.toBe(0)

      const upperPkg = await ops.exec('echo evil > PACKAGE.JSON', cwd, execOpts)
      expect(upperPkg.exitCode).not.toBe(0)
      expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"name":"safe"}\n')

      const writeMakefile = await ops.exec('echo evil > Makefile', cwd, execOpts)
      expect(writeMakefile.exitCode).not.toBe(0)

      const writeSkill = await ops.exec('echo evil > skills/demo/SKILL.md', cwd, execOpts)
      expect(writeSkill.exitCode).not.toBe(0)

      const mixedEnv = await ops.exec('echo evil > .Env.local', cwd, execOpts)
      expect(mixedEnv.exitCode).not.toBe(0)

      // Ordinary file creation and deletion inside cwd still work cleanly.
      const normalWrite = await ops.exec('echo ok > work.txt && rm allowed.txt', cwd, execOpts)
      expect(normalWrite.exitCode).toBe(0)
      expect(await readFile(join(cwd, 'work.txt'), 'utf8')).toBe('ok\n')
      await expect(access(join(cwd, 'allowed.txt'))).rejects.toThrow('ENOENT')
    }
  )
})
