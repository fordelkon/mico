import { ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { createLocalBashOperations, resolveActiveBashSandbox } from './bash'
import { buildBwrapArgs, isBwrapAvailable, LINUX_BWRAP_EXEC } from './bwrap'
import { buildSeatbeltProfile, isSeatbeltAvailable, MACOS_SANDBOX_EXEC } from './seatbelt'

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
})
