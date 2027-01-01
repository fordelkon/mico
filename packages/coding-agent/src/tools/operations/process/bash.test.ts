import { ChildProcess, type SpawnOptions } from 'node:child_process'
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_DEV_ALLOWLIST_DOMAINS,
  isKernelContainedForWorkspaceBash,
  isNetworkContained
} from '../../../governance/sandbox/sandbox-posture'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'
import { createLocalBashOperations, resolveActiveBashSandbox, resolveSandboxPosture } from './bash'
import { isMxcAvailable } from '../sandbox/mxc'
import { scrubbedParentEnv } from './child'
import {
  BWRAP_EGRESS_SOCKET_ENV_VAR,
  BWRAP_EGRESS_SOCKET_PATH,
  LINUX_BWRAP_EXEC,
  buildBwrapArgs,
  buildBwrapInvocation,
  isBwrapAvailable
} from '../sandbox/bwrap'
import {
  MACOS_SANDBOX_EXEC,
  buildSeatbeltProfile,
  isSeatbeltAvailable,
  resolveDefaultDeniedHostReadPaths
} from '../sandbox/seatbelt'

function createFakeChildProcess() {
  const child = new ChildProcess()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.defineProperty(child, 'stdout', { value: stdout, configurable: true })
  Object.defineProperty(child, 'stderr', { value: stderr, configurable: true })
  Object.defineProperty(child, 'pid', { value: 4242, configurable: true })
  return { child, stdout, stderr }
}

function createImmediateOkSpawner(
  captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }>
) {
  return (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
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
}

function isAddressInfo(address: string | AddressInfo | null): address is AddressInfo {
  return address !== null && Object.prototype.hasOwnProperty.call(address, 'port')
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

  it('user enables allowlist-proxy when building Seatbelt or bwrap specs, then only proxy loopback ports or UDS mounts are permitted', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-allowlist-proxy-')
    const shell = { executable: '/bin/sh', arguments: ['-c'] }

    const seatbeltProfile = buildSeatbeltProfile(cwd, {
      networkPolicy: 'allowlist-proxy',
      egressProxy: { httpPort: 41234, socksPort: 41235 }
    })
    expect(seatbeltProfile).toContain('(deny network*)')
    expect(seatbeltProfile).toContain('(allow network-outbound (remote ip "localhost:41234"))')
    expect(seatbeltProfile).toContain('(allow network-outbound (remote ip "localhost:41235"))')

    const seatbeltFailClosed = buildSeatbeltProfile(cwd, {
      networkPolicy: 'allowlist-proxy'
    })
    expect(seatbeltFailClosed).toContain('(deny network*)')
    expect(seatbeltFailClosed).not.toContain('(allow network-outbound')

    const unixSocketPath = join(cwd, 'egress.sock')
    const bwrapInvocation = buildBwrapInvocation(cwd, shell, 'echo proxied', undefined, {
      denyHostCredentialReads: false,
      networkPolicy: 'allowlist-proxy',
      egressProxy: { unixSocketPath }
    })
    const separatorIndex = bwrapInvocation.args.indexOf('--')
    const unshareNetIndex = bwrapInvocation.args.indexOf('--unshare-net')
    const bindSocketIndex = bwrapInvocation.args.indexOf(BWRAP_EGRESS_SOCKET_PATH)
    expect(unshareNetIndex).toBeGreaterThan(-1)
    expect(unshareNetIndex).toBeLessThan(separatorIndex)
    expect(bindSocketIndex).toBeGreaterThan(1)
    expect(bindSocketIndex).toBeLessThan(separatorIndex)
    expect(bwrapInvocation.args[bindSocketIndex - 2]).toBe('--bind')
    expect(bwrapInvocation.args[bindSocketIndex - 1]).toBe(unixSocketPath)
    expect(bwrapInvocation.env).toEqual({
      [BWRAP_EGRESS_SOCKET_ENV_VAR]: BWRAP_EGRESS_SOCKET_PATH,
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1'
    })
  })

  it('user configures read-only sandboxMode when building Seatbelt or bwrap specs, then workspace write access is omitted', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-readonly-spec-')
    const canonicalCwd = await realpath(cwd)
    const shell = { executable: '/bin/sh', arguments: ['-c'] }

    const seatbeltProfile = buildSeatbeltProfile(cwd, {
      sandboxMode: 'read-only',
      denyHostCredentialReads: false
    })
    const allowWriteBlockStart = seatbeltProfile.indexOf('(allow file-write*')
    const allowWriteBlockEnd = seatbeltProfile.indexOf('\n)', allowWriteBlockStart)
    const allowWriteBlock = seatbeltProfile.slice(allowWriteBlockStart, allowWriteBlockEnd + 2)
    expect(allowWriteBlock).not.toContain(`(subpath ${JSON.stringify(canonicalCwd)})`)
    expect(allowWriteBlock).toContain('(literal "/dev/null")')
    expect(seatbeltProfile).toContain(
      `(deny file-write*\n  (subpath ${JSON.stringify(canonicalCwd)})\n)`
    )

    const bwrapArgs = buildBwrapArgs(cwd, shell, 'echo ro', undefined, {
      sandboxMode: 'read-only',
      denyHostCredentialReads: false
    })
    let hasWritableCwdBind = false
    for (let i = 0; i + 2 < bwrapArgs.length; i += 1) {
      if (
        bwrapArgs[i] === '--bind' &&
        bwrapArgs[i + 1] === canonicalCwd &&
        bwrapArgs[i + 2] === canonicalCwd
      ) {
        hasWritableCwdBind = true
      }
    }
    expect(hasWritableCwdBind).toBe(false)
    expect(bwrapArgs.slice(0, 3)).toEqual(['--ro-bind', '/', '/'])
  })

  it('user runs Bash with denyNetwork allowlist-proxy or full-access when spawning, then flags proxy env and bypass apply', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-ops-net-')
    await mkdir(join(cwd, '.git'), { recursive: true })

    const captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
    const spawnImmediateOk = createImmediateOkSpawner(captured)
    const execOpts = {
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      onStdout: () => {},
      onStderr: () => {}
    }

    const seatbeltOps = createLocalBashOperations({
      sandbox: 'seatbelt',
      denyNetwork: true,
      spawnProcess: spawnImmediateOk
    })
    await seatbeltOps.exec('echo isolated', cwd, execOpts)

    const bwrapOps = createLocalBashOperations({
      sandbox: 'bwrap',
      denyNetwork: true,
      spawnProcess: spawnImmediateOk
    })
    await bwrapOps.exec('echo isolated', cwd, execOpts)

    const seatbeltProxyOps = createLocalBashOperations({
      sandbox: 'seatbelt',
      networkPolicy: 'allowlist-proxy',
      allowlistDomains: ['api.github.com'],
      spawnProcess: spawnImmediateOk
    })
    await seatbeltProxyOps.exec('echo proxied', cwd, execOpts)

    // Windows can verify the bwrap invocation with an injected endpoint, but cannot
    // host the Linux filesystem socket through Node's named-pipe API.
    const injectedSocket = process.platform === 'win32' ? join(cwd, 'egress.sock') : undefined
    if (injectedSocket) await writeFile(injectedSocket, 'external endpoint')
    const bwrapProxyOps = createLocalBashOperations({
      sandbox: 'bwrap',
      egressProxy: injectedSocket ? { unixSocketPath: injectedSocket } : undefined,
      networkPolicy: 'allowlist-proxy',
      allowlistDomains: ['api.github.com'],
      spawnProcess: spawnImmediateOk
    })
    await bwrapProxyOps.exec('echo proxied', cwd, execOpts)

    const fullAccessOps = createLocalBashOperations({
      sandbox: 'seatbelt',
      sandboxMode: 'full-access',
      failClosed: true,
      spawnProcess: spawnImmediateOk
    })
    await fullAccessOps.exec('echo direct', cwd, execOpts)

    expect(captured[0]?.command).toBe(MACOS_SANDBOX_EXEC)
    expect(captured[0]?.args[1]).toContain('(deny network*)')

    expect(captured[1]?.command).toBe(LINUX_BWRAP_EXEC)
    expect(captured[1]?.args).toContain('--unshare-net')

    // Seatbelt allowlist-proxy started an ephemeral proxy, allowed its exact ports, and injected proxy env.
    const seatbeltProxyEnv = captured[2]?.options.env
    const seatbeltProxyProfile = captured[2]?.args[1] ?? ''
    expect(captured[2]?.command).toBe(MACOS_SANDBOX_EXEC)
    expect(seatbeltProxyEnv?.HTTP_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(seatbeltProxyEnv?.HTTPS_PROXY).toBe(seatbeltProxyEnv?.HTTP_PROXY)
    expect(seatbeltProxyEnv?.ALL_PROXY).toMatch(/^socks5h:\/\/127\.0\.0\.1:\d+$/)
    expect(seatbeltProxyEnv?.http_proxy).toBe(seatbeltProxyEnv?.HTTP_PROXY)
    expect(seatbeltProxyEnv?.https_proxy).toBe(seatbeltProxyEnv?.HTTPS_PROXY)
    expect(seatbeltProxyEnv?.all_proxy).toBe(seatbeltProxyEnv?.ALL_PROXY)
    expect(seatbeltProxyEnv?.NO_PROXY).toBe('localhost,127.0.0.1')
    const httpPort = Number((seatbeltProxyEnv?.HTTP_PROXY ?? '').split(':').at(-1))
    const socksPort = Number((seatbeltProxyEnv?.ALL_PROXY ?? '').split(':').at(-1))
    expect(seatbeltProxyProfile).toContain(
      `(allow network-outbound (remote ip "localhost:${httpPort}"))`
    )
    expect(seatbeltProxyProfile).toContain(
      `(allow network-outbound (remote ip "localhost:${socksPort}"))`
    )

    // bwrap mounts the endpoint. The host cleans up sockets it owns after exit.
    const bwrapProxyArgs = captured[3]?.args ?? []
    const bwrapSocketTargetIdx = bwrapProxyArgs.indexOf(BWRAP_EGRESS_SOCKET_PATH)
    const bwrapHostSocketPath = bwrapProxyArgs[bwrapSocketTargetIdx - 1] ?? ''
    expect(captured[3]?.command).toBe(LINUX_BWRAP_EXEC)
    expect(bwrapProxyArgs).toContain('--unshare-net')
    expect(bwrapSocketTargetIdx).toBeGreaterThan(1)
    expect(captured[3]?.options.env?.[BWRAP_EGRESS_SOCKET_ENV_VAR]).toBe(BWRAP_EGRESS_SOCKET_PATH)
    expect(captured[3]?.options.env?.NO_PROXY).toBe('localhost,127.0.0.1')
    const generatedSocket = expect.stringMatching(/egress\.sock$/)
    expect(bwrapHostSocketPath).toEqual(injectedSocket ?? generatedSocket)
    const endpoint = await readFile(bwrapHostSocketPath, 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    )
    expect(endpoint).toBe(injectedSocket ? 'external endpoint' : undefined)

    // full-access bypassed OS sandbox cleanly even with sandbox='seatbelt' and failClosed=true.
    expect(captured[4]?.command).not.toBe(MACOS_SANDBOX_EXEC)
    expect(captured[4]?.command).not.toBe(LINUX_BWRAP_EXEC)
  })

  it('user resolves sandbox posture when configuring sandbox modes, then kernel and network containment predicates match', () => {
    const fakeSpawner = createImmediateOkSpawner([])
    const contained = resolveSandboxPosture({
      sandbox: 'seatbelt',
      sandboxMode: 'workspace-write',
      networkPolicy: 'allowlist-proxy',
      failClosed: true,
      inWorktree: true,
      spawnProcess: fakeSpawner
    })
    expect(contained).toEqual({
      engine: 'seatbelt',
      mode: 'workspace-write',
      networkPolicy: 'allowlist-proxy',
      failClosed: true,
      allowlistDomains: [...DEFAULT_DEV_ALLOWLIST_DOMAINS],
      inWorktree: true
    })
    expect(isKernelContainedForWorkspaceBash(contained)).toBe(true)
    expect(isNetworkContained(contained)).toBe(true)

    const unrestrictedNet = resolveSandboxPosture({
      sandbox: 'bwrap',
      sandboxMode: 'workspace-write',
      networkPolicy: 'unrestricted',
      spawnProcess: fakeSpawner
    })
    expect(isKernelContainedForWorkspaceBash(unrestrictedNet)).toBe(false)
    expect(isNetworkContained(unrestrictedNet)).toBe(false)

    const readOnlyDenied = resolveSandboxPosture({
      sandbox: 'bwrap',
      sandboxMode: 'read-only',
      networkPolicy: 'deny',
      spawnProcess: fakeSpawner
    })
    expect(isKernelContainedForWorkspaceBash(readOnlyDenied)).toBe(true)
    expect(isNetworkContained(readOnlyDenied)).toBe(true)

    const fullAccess = resolveSandboxPosture({
      sandbox: 'seatbelt',
      sandboxMode: 'full-access',
      networkPolicy: 'deny',
      spawnProcess: fakeSpawner
    })
    expect(fullAccess.engine).toBe('none')
    expect(fullAccess.networkPolicy).toBe('unrestricted')
    expect(isKernelContainedForWorkspaceBash(fullAccess)).toBe(false)
    expect(isNetworkContained(fullAccess)).toBe(false)
    expect(isKernelContainedForWorkspaceBash(undefined)).toBe(false)
    expect(isNetworkContained(undefined)).toBe(false)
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
          : isMxcAvailable()
            ? 'mxc'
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

  it.runIf(isSeatbeltAvailable())(
    'user enables allowlist-proxy in live Seatbelt when running Bash, then proxy loopback port connects while other ports fail with EPERM',
    async () => {
      const cwd = await createTemporaryWorkspace('mico-seatbelt-proxy-live-')
      const proxyStub = createNetServer((socket) => socket.end('PROXY-OK'))
      const otherServer = createNetServer((socket) => socket.end('OTHER-NO'))
      await Promise.all([
        new Promise<void>((resolve) => proxyStub.listen(0, '127.0.0.1', () => resolve())),
        new Promise<void>((resolve) => otherServer.listen(0, '127.0.0.1', () => resolve()))
      ])

      try {
        const proxyAddr = proxyStub.address()
        const otherAddr = otherServer.address()
        const proxyPort = isAddressInfo(proxyAddr) ? proxyAddr.port : 0
        const otherPort = isAddressInfo(otherAddr) ? otherAddr.port : 0

        const probeScript = [
          "const net = require('node:net');",
          'function probe(port) {',
          '  return new Promise((res) => {',
          "    const c = net.connect(port, '127.0.0.1');",
          "    let out = '';",
          "    c.on('data', (d) => { out += d.toString(); });",
          "    c.on('end', () => res('OK:' + out));",
          "    c.on('error', (e) => res('ERR:' + e.code));",
          '  });',
          '}',
          `Promise.all([probe(${proxyPort}), probe(${otherPort})]).then((r) => { console.log(JSON.stringify(r)); });`
        ].join(' ')

        const ops = createLocalBashOperations({
          sandbox: 'seatbelt',
          networkPolicy: 'allowlist-proxy',
          egressProxy: { httpPort: proxyPort }
        })
        const stdoutChunks: string[] = []
        const result = await ops.exec(`node -e ${JSON.stringify(probeScript)}`, cwd, {
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          onStdout: (chunk) => stdoutChunks.push(chunk),
          onStderr: () => {}
        })

        expect(result.exitCode).toBe(0)
        expect(stdoutChunks.join('').trim()).toBe(JSON.stringify(['OK:PROXY-OK', 'ERR:EPERM']))
      } finally {
        await Promise.all([
          new Promise<void>((resolve) => proxyStub.close(() => resolve())),
          new Promise<void>((resolve) => otherServer.close(() => resolve()))
        ])
      }
    }
  )

  it('user builds default sandbox profiles when host credential protection is default or disabled, then Tier-0 locks and host paths toggle cleanly', async () => {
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
    // Tier-0 paths remain kernel write-locked.
    expect(defaultProfile).toContain('/.git"')
    expect(defaultProfile).toContain('/.husky"')
    expect(defaultProfile).toContain('/.mico"')
    expect(defaultProfile).toContain('/.npmrc"')
    expect(defaultProfile).toContain('/.pre-commit-config.yaml"')
    expect(defaultProfile).toContain('/.bashrc"')
    // Tier-1 build/doc/CI files are not write-locked by the OS sandbox.
    expect(defaultProfile).not.toContain('package.json')
    expect(defaultProfile).not.toContain('Cargo.toml')
    expect(defaultProfile).not.toContain('Makefile')
    expect(defaultProfile).not.toContain('pyproject.toml')
    expect(defaultProfile).not.toContain('/.github"')
    expect(defaultProfile).not.toContain('AGENTS.md')
    expect(defaultProfile).not.toContain('DESIGN.md')

    const optedOutProfile = buildSeatbeltProfile(cwd, { denyHostCredentialReads: false })
    expect(optedOutProfile).not.toContain('(deny file-read*')
    expect(optedOutProfile).not.toContain('(deny file-write-unlink')
  })

  it('user builds bwrap args when Tier-0 and Tier-1 files exist, then only Tier-0 paths are write-locked', async () => {
    const cwd = await createTemporaryWorkspace('mico-bwrap-hardened-')
    const canonicalCwd = await realpath(cwd)
    await mkdir(join(cwd, 'packages', 'app', '.cargo'), { recursive: true })
    await mkdir(join(cwd, 'node_modules', 'dep'), { recursive: true })
    await mkdir(join(cwd, '.husky'), { recursive: true })
    await mkdir(join(cwd, '.github', 'workflows'), { recursive: true })
    await writeFile(join(cwd, 'package.json'), '{"name":"root"}\n')
    await writeFile(join(cwd, 'Cargo.toml'), '[package]\n')
    await writeFile(join(cwd, 'Makefile'), 'all:\n\t@true\n')
    await writeFile(join(cwd, 'pyproject.toml'), '[project]\n')
    await writeFile(join(cwd, 'AGENTS.md'), '# Agents\n')
    await writeFile(join(cwd, 'DESIGN.md'), '# Design\n')
    await writeFile(join(cwd, '.env.example'), 'FOO=bar\n')
    await writeFile(join(cwd, '.env.sample'), 'FOO=bar\n')
    await writeFile(join(cwd, '.env.template'), 'FOO=bar\n')
    await writeFile(join(cwd, '.env.dist'), 'FOO=bar\n')
    await writeFile(join(cwd, '.github', 'workflows', 'ci.yml'), 'name: ci\n')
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

    // Tier-0 root & nested protected paths are read-only bound.
    expect(args).toContain(join(canonicalCwd, '.husky'))
    expect(args).toContain(join(canonicalCwd, 'packages', 'app', '.env.local'))
    expect(args).toContain(join(canonicalCwd, 'packages', 'app', '.yarnrc.cjs'))
    expect(args).toContain(join(canonicalCwd, 'packages', 'app', '.cargo', 'config.toml'))
    // Tier-1 files, safe .env templates, and node_modules are NOT write-locked by bwrap.
    expect(args).not.toContain(join(canonicalCwd, 'package.json'))
    expect(args).not.toContain(join(canonicalCwd, 'Cargo.toml'))
    expect(args).not.toContain(join(canonicalCwd, 'Makefile'))
    expect(args).not.toContain(join(canonicalCwd, 'pyproject.toml'))
    expect(args).not.toContain(join(canonicalCwd, 'AGENTS.md'))
    expect(args).not.toContain(join(canonicalCwd, 'DESIGN.md'))
    expect(args).not.toContain(join(canonicalCwd, '.github'))
    expect(args).not.toContain(join(canonicalCwd, '.env.example'))
    expect(args).not.toContain(join(canonicalCwd, '.env.sample'))
    expect(args).not.toContain(join(canonicalCwd, '.env.template'))
    expect(args).not.toContain(join(canonicalCwd, '.env.dist'))
    expect(args).not.toContain(join(canonicalCwd, 'node_modules', 'dep', '.env'))

    // Non-existent top-level Tier-0 protected files are stub-masked with `/dev/null`.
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
    'user runs workspace-write and read-only commands in live Seatbelt, then Tier-0 locks and read-only hold while Tier-1 and env templates stay writable',
    async () => {
      const cwd = await createTemporaryWorkspace('mico-seatbelt-hardened-live-')
      await mkdir(join(cwd, 'secrets'), { recursive: true })
      await mkdir(join(cwd, '.git'), { recursive: true })
      await mkdir(join(cwd, '.husky'), { recursive: true })
      await mkdir(join(cwd, '.github', 'workflows'), { recursive: true })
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

      // Tier-0 control & credential paths (including APFS case variants and .git/.env.example) are denied.
      const mixedEnv = await ops.exec('echo evil > .Env.local', cwd, execOpts)
      expect(mixedEnv.exitCode).not.toBe(0)

      const writeHusky = await ops.exec('echo evil > .husky/pre-commit', cwd, execOpts)
      expect(writeHusky.exitCode).not.toBe(0)

      const writeNpmrc = await ops.exec('echo evil > .NPMRC', cwd, execOpts)
      expect(writeNpmrc.exitCode).not.toBe(0)

      const writeBashrc = await ops.exec('echo evil > .bashrc', cwd, execOpts)
      expect(writeBashrc.exitCode).not.toBe(0)

      const writeGitEnvExample = await ops.exec('echo evil > .git/.env.example', cwd, execOpts)
      expect(writeGitEnvExample.exitCode).not.toBe(0)

      // Tier-1 files and safe .env templates remain writable in workspace-write mode.
      const writePkg = await ops.exec('echo \'{"name":"updated"}\' > package.json', cwd, execOpts)
      expect(writePkg.exitCode).toBe(0)

      const writeAgents = await ops.exec('echo "# agents" > AGENTS.md', cwd, execOpts)
      expect(writeAgents.exitCode).toBe(0)

      const writeGithub = await ops.exec(
        'echo "name: ci" > .github/workflows/ci.yml',
        cwd,
        execOpts
      )
      expect(writeGithub.exitCode).toBe(0)

      const writeEnvExample = await ops.exec('echo "KEY=example" > .env.example', cwd, execOpts)
      expect(writeEnvExample.exitCode).toBe(0)

      const writeEnvSample = await ops.exec('echo "KEY=sample" > .Env.Sample', cwd, execOpts)
      expect(writeEnvSample.exitCode).toBe(0)

      // Ordinary file creation and deletion inside cwd still work cleanly.
      const normalWrite = await ops.exec('echo ok > work.txt && rm allowed.txt', cwd, execOpts)
      expect(normalWrite.exitCode).toBe(0)
      expect(await readFile(join(cwd, 'work.txt'), 'utf8')).toBe('ok\n')
      await expect(access(join(cwd, 'allowed.txt'))).rejects.toThrow('ENOENT')

      // Kernel read-only mode denies writing even ordinary files inside cwd while allowing reads.
      const readOnlyOps = createLocalBashOperations({
        sandbox: 'seatbelt',
        sandboxMode: 'read-only'
      })
      const roWrite = await readOnlyOps.exec('echo blocked > ro-attempt.txt', cwd, execOpts)
      expect(roWrite.exitCode).not.toBe(0)
      await expect(access(join(cwd, 'ro-attempt.txt'))).rejects.toThrow('ENOENT')

      const roOut: string[] = []
      const roRead = await readOnlyOps.exec('cat work.txt', cwd, {
        ...execOpts,
        onStdout: (chunk) => roOut.push(chunk)
      })
      expect(roRead.exitCode).toBe(0)
      expect(roOut.join('').trim()).toBe('ok')
    }
  )

  it('user runs consecutive proxied commands when Seatbelt is active, then one proxy is reused', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-proxy-reuse-')
    const captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
    const ops = createLocalBashOperations({
      sandbox: 'seatbelt',
      networkPolicy: 'allowlist-proxy',
      allowlistDomains: ['registry.npmjs.org'],
      spawnProcess: createImmediateOkSpawner(captured)
    })
    const execOpts = {
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      onStdout: () => {},
      onStderr: () => {}
    }

    await ops.exec('echo first', cwd, execOpts)
    await ops.exec('echo second', cwd, execOpts)

    expect(captured).toHaveLength(2)
    expect(captured[0]?.options.env?.HTTP_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(captured[1]?.options.env?.HTTP_PROXY).toBe(captured[0]?.options.env?.HTTP_PROXY)
    expect(captured[1]?.options.env?.ALL_PROXY).toBe(captured[0]?.options.env?.ALL_PROXY)
    // Compiled Seatbelt profile is served identically from the SBPL cache across both calls.
    expect(captured[1]?.args[1]).toBe(captured[0]?.args[1])

    const scrubbed = scrubbedParentEnv({
      PATH: '/usr/bin:/bin',
      BASH_ENV: '/tmp/evil.sh',
      ENV: '/tmp/shinit.sh',
      LD_PRELOAD: '/tmp/preload.so',
      DYLD_INSERT_LIBRARIES: '/tmp/inject.dylib',
      DYLD_FRAMEWORK_PATH: '/tmp/fw'
    })
    expect(scrubbed.BASH_ENV).toBeUndefined()
    expect(scrubbed.ENV).toBeUndefined()
    expect(scrubbed.LD_PRELOAD).toBeUndefined()
    expect(scrubbed.DYLD_INSERT_LIBRARIES).toBeUndefined()
    expect(scrubbed.DYLD_FRAMEWORK_PATH).toBeUndefined()
  })
})
