import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { type AddressInfo, createServer } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BashExecOptions } from '../types'
import { buildHardenedGitEnv, runGit } from '../../../workspace/snapshot'
import { createLocalBashOperations, resolveSandboxPosture } from '../process/bash'
import { isMxcAvailable } from './mxc'
import { createWorktreeWorkerBashOperations } from '../../../agents/isolation/worktree-pool/sandbox'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'

afterEach(removeTemporaryPaths)

function isTcpAddress(value: AddressInfo | string | null): value is AddressInfo {
  return value !== null && Object.prototype.hasOwnProperty.call(value, 'port')
}

function capture() {
  let output = ''
  const options: BashExecOptions = {
    timeoutMs: 10000,
    signal: new AbortController().signal,
    onStdout: (text) => {
      output += text
    },
    onStderr: (text) => {
      output += text
    }
  }
  return { options, output: () => output }
}

describe('Microsoft MXC', () => {
  it('user selects MXC when native isolation is unavailable, then no ordinary process starts', async () => {
    const spawnProcess = vi.fn<() => never>(() => {
      throw new Error('Unexpected host shell')
    })
    const config = { sandbox: 'mxc' as const, failClosed: false, spawnProcess }
    expect(resolveSandboxPosture(config)).toMatchObject({
      engine: 'none',
      unavailableBackend: 'mxc',
      failClosed: true,
      networkPolicy: 'deny'
    })
    await expect(
      createLocalBashOperations(config).exec('echo blocked', process.cwd(), capture().options)
    ).rejects.toThrow('MXC')
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  describe.runIf(isMxcAvailable())('native ProcessContainer', () => {
    it('user checks a tool version when a workspace script shares its name, then cmd uses the installed tool', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-shadow-')
      await writeFile(join(cwd, 'node.cmd'), '@echo unexpected workspace script')
      const local = join(cwd, 'nodejs')
      await mkdir(local)
      await writeFile(join(local, 'node.exe'), 'not an installed tool')
      const out = capture()
      const result = await createLocalBashOperations({
        sandbox: 'mxc',
        mxcToolRoots: [local]
      }).exec('node --version', cwd, out.options)
      expect(result.exitCode).toBe(0)
      expect(out.output().trim()).toMatch(/^v\d+\.\d+\.\d+$/)
    })

    it('user runs git status when the workspace is empty, then MXC explains the missing repository', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-empty-')
      const out = capture()
      const result = await createLocalBashOperations({ sandbox: 'mxc' }).exec(
        'git status',
        cwd,
        out.options
      )
      expect(result.exitCode).toBe(128)
      expect(out.output()).toContain('no .git directory')
    })

    it('user stages a repository when MXC grants metadata writes, then Git can read but cannot edit protected files', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-stage-')
      const git = { cwd, env: buildHardenedGitEnv() }
      await runGit('git', ['init', '--quiet'], git)
      await mkdir(join(cwd, '.git', 'info'), { recursive: true })
      await mkdir(join(cwd, '.git', 'hooks'), { recursive: true })
      await writeFile(join(cwd, '.git', 'info', 'attributes'), '*.txt text\n')
      await writeFile(join(cwd, '.git', 'config.worktree'), '[core]\n')
      await writeFile(join(cwd, '.gitattributes'), '*.txt eol=lf\n')
      await writeFile(join(cwd, 'tracked.txt'), 'original\n')
      const ops = createLocalBashOperations({ sandbox: 'mxc' })
      const add = capture()
      const staged = await ops.exec('git add .', cwd, {
        ...add.options,
        gitWriteAccess: 'metadata'
      })
      expect(staged.exitCode).toBe(0)
      expect(add.output()).not.toContain('Permission denied')
      expect(await runGit('git', ['diff', '--cached', '--name-only'], git)).toContain(
        '.gitattributes'
      )
      // Probe the kernel policy directly, independently of the shell classifier.
      const protectedPaths = [
        '.git/config',
        '.git/config.worktree',
        '.git/info/attributes',
        '.gitattributes'
      ]
      await writeFile(
        join(cwd, 'check.cjs'),
        [
          "const fs = require('node:fs')",
          `const readable = ${JSON.stringify(protectedPaths)}`,
          'for (const p of readable) fs.readFileSync(p)',
          "for (const p of [...readable, '.git/config.lock', '.git/hooks/pre-commit']) {",
          "  try { fs.writeFileSync(p, 'changed') } catch (e) {",
          "    if (e.code === 'EACCES' || e.code === 'EPERM') continue",
          '    throw e',
          '  }',
          '  throw Error(p)',
          '}'
        ].join('\n')
      )
      const probe = capture()
      const result = await ops.exec('node check.cjs', cwd, {
        ...probe.options,
        gitWriteAccess: 'metadata'
      })
      expect(probe.output()).toBe('')
      expect(result.exitCode).toBe(0)
    })

    it('user inspects Git when a path is blocked or a worker is isolated, then neither scope exposes the repository', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-blocked-')
      await runGit('git', ['init', '--quiet'], { cwd, env: buildHardenedGitEnv() })
      await writeFile(join(cwd, 'file.txt'), 'change\n')
      const config = { sandbox: 'mxc', mxcReadGitMetadata: true } as const
      const blocked = createLocalBashOperations({ ...config, deniedReadPaths: ['.git/config'] })
      const worker = createWorktreeWorkerBashOperations(cwd, config)
      for (const ops of [blocked, worker]) {
        const status = capture()
        const read = await ops.exec('git status', cwd, {
          ...status.options,
          gitInspection: 'status'
        })
        expect(read.exitCode).toBe(128)
        expect(status.output()).toContain('blocked paths')
        const write = await ops.exec('git add file.txt', cwd, {
          ...capture().options,
          gitWriteAccess: 'metadata'
        })
        expect(write.exitCode).toBe(128)
      }
      const readOnly = createLocalBashOperations({ sandbox: 'mxc', sandboxMode: 'read-only' })
      const status = capture()
      const inspected = await readOnly.exec('git status', cwd, {
        ...status.options,
        gitInspection: 'status'
      })
      expect(inspected.exitCode).toBe(0)
      expect(status.output()).toContain('file.txt')
      const add = await readOnly.exec('git add file.txt', cwd, {
        ...capture().options,
        gitWriteAccess: 'metadata'
      })
      expect(add.exitCode).not.toBe(0)
      await expect(readFile(join(cwd, '.git', 'index'))).rejects.toThrow(/ENOENT/)
    })

    it('user initializes Git when an isolated worker is already running, then later calls still cannot read metadata', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-worker-init-')
      const worker = createWorktreeWorkerBashOperations(cwd, {
        sandbox: 'mxc',
        mxcReadGitMetadata: true
      })
      expect((await worker.exec('echo ready', cwd, capture().options)).exitCode).toBe(0)
      await runGit('git', ['init', '--quiet'], { cwd, env: buildHardenedGitEnv() })
      const out = capture()
      const result = await worker.exec('git status', cwd, {
        ...out.options,
        gitInspection: 'status'
      })
      expect(result.exitCode).toBe(128)
      expect(out.output()).toContain('Git metadata is protected')
    })

    it('user allows Git reads when a worktree points elsewhere, then the pointer stays protected', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-pointer-')
      await writeFile(join(cwd, '.git'), 'gitdir: ../private')
      const ops = createLocalBashOperations({ sandbox: 'mxc', mxcReadGitMetadata: true })
      const out = capture()
      const result = await ops.exec('type .git', cwd, out.options)
      expect(result.exitCode).not.toBe(0)
      expect(out.output()).not.toContain('../private')
    })

    it('user allows Git reads when reviewing a repository, then status and diff work but metadata stays protected', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-git-')
      const git = { cwd, env: buildHardenedGitEnv() }
      await runGit('git', ['init', '--quiet'], git)
      await writeFile(join(cwd, 'tracked.txt'), 'original\n')
      await runGit('git', ['add', 'tracked.txt'], git)
      await writeFile(join(cwd, 'tracked.txt'), 'edited\n')
      const options = { sandbox: 'mxc' as const, mxcReadGitMetadata: true }
      const protectedOutput = capture()
      await createLocalBashOperations({ sandbox: 'mxc' }).exec(
        'git status',
        cwd,
        protectedOutput.options
      )
      expect(protectedOutput.output()).toContain('Git metadata is protected')
      const ops = createLocalBashOperations(options)
      const out = capture()
      const result = await ops.exec('git status --short && git diff', cwd, out.options)
      expect(out.output()).toContain('AM tracked.txt')
      expect(out.output()).toContain('+edited')
      expect(result.exitCode).toBe(0)
      const config = join(cwd, '.git', 'config')
      const before = await readFile(config, 'utf8')
      const write = await ops.exec('echo unsafe>.git/config', cwd, capture().options)
      expect(write.exitCode).not.toBe(0)
      expect(await readFile(config, 'utf8')).toBe(before)
      const blocked = createLocalBashOperations({ ...options, deniedReadPaths: ['.git'] })
      expect((await blocked.exec('type .git\\config', cwd, capture().options)).exitCode).not.toBe(0)
    })

    it('user prints Unicode when MXC runs cmd, then both output streams preserve the text', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-unicode-')
      const out = capture()
      const result = await createLocalBashOperations({ sandbox: 'mxc' }).exec(
        'echo "中文 & 输出!" & echo 中文错误 1>&2 & exit /b 7',
        cwd,
        out.options
      )
      expect(out.output()).not.toContain('\uFFFD')
      expect(out.output()).toContain('"中文 & 输出!"')
      expect(out.output()).toContain('中文错误')
      expect(result.exitCode).toBe(7)
    })

    it('user runs tools when MXC is active, then children find rg and writable scratch', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-tools-')
      await writeFile(
        join(cwd, 'check.cjs'),
        [
          "const fs = require('node:fs')",
          "const path = require('node:path')",
          "fs.writeFileSync(path.join(require('node:os').tmpdir(), 'test.tmp'), 'ok')",
          "if (process.env.CARGO_HOME !== path.join(process.env.HOME, 'cargo')) process.exit(2)",
          "require('node:child_process').execFileSync('rg', ['--version'], { stdio: 'inherit' })"
        ].join('\n')
      )
      const out = capture()
      const ops = createLocalBashOperations({ sandbox: 'mxc', sandboxMode: 'read-only' })
      const result = await ops.exec('node check.cjs', cwd, out.options)
      expect(out.output()).toContain('ripgrep')
      expect(result.exitCode).toBe(0)
    })

    it('user runs a command when the workspace is writable, then child processes cannot write outside it or read protected files', async () => {
      const parent = await createTemporaryWorkspace('mico-mxc-test-')
      const cwd = join(parent, 'project with spaces')
      await mkdir(cwd)
      await mkdir(join(cwd, '.git'))
      for (const path of ['secret.txt', '.env.local', '.git/config', '../outside.txt'])
        await writeFile(join(cwd, path), 'private')
      await writeFile(
        join(cwd, 'check.cjs'),
        [
          "const fs = require('node:fs')",
          "for (const p of ['secret.txt', '.env.local', '.git/config', '../outside.txt']) {",
          '  try { fs.readFileSync(p); process.exit(10) } catch {}',
          "  try { fs.writeFileSync(p, 'changed'); process.exit(11) } catch {}",
          '}',
          "fs.writeFileSync('result.txt','ok')",
          "console.log('passed')"
        ].join('\n')
      )
      const out = capture()
      const config = { sandbox: 'mxc' as const, deniedReadPaths: ['secret.txt'] }
      expect(
        resolveSandboxPosture({ sandbox: 'auto', networkPolicy: 'allowlist-proxy' })
      ).toMatchObject({
        engine: 'mxc',
        networkPolicy: 'deny',
        failClosed: true
      })
      const result = await createLocalBashOperations(config).exec(
        'node check.cjs',
        cwd,
        out.options
      )
      expect(result).toEqual({ exitCode: 0, timedOut: false })
      expect(out.output()).toContain('passed')
      expect(await readFile(join(cwd, 'result.txt'), 'utf8')).toBe('ok')
      expect(await readFile(join(parent, 'outside.txt'), 'utf8')).toBe('private')
      const readonly = createLocalBashOperations({ ...config, sandboxMode: 'read-only' })
      const denied = await readonly.exec('echo changed>result.txt', cwd, out.options)
      expect(denied.exitCode).not.toBe(0)
      expect(await readFile(join(cwd, 'result.txt'), 'utf8')).toBe('ok')
    })

    it('user runs offline code when a loopback server is listening, then the child cannot connect', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-network-')
      const received = vi.fn<() => void>()
      const server = createServer((socket) => {
        received()
        socket.end()
      })
      await new Promise<void>((resolve, reject) =>
        server.once('error', reject).listen(0, '127.0.0.1', resolve)
      )
      try {
        const address = server.address()
        if (!isTcpAddress(address)) throw new Error('Missing test port')
        await writeFile(
          join(cwd, 'client.cjs'),
          [
            `const socket=require('node:net').connect(${address.port},'127.0.0.1')`,
            "socket.on('connect',()=>process.exit(2))",
            "socket.on('error',()=>console.log('denied'))",
            "socket.setTimeout(1500,()=>{socket.destroy(); console.log('denied')})"
          ].join('\n')
        )
        const out = capture()
        const result = await createLocalBashOperations({ sandbox: 'mxc' }).exec(
          'node client.cjs',
          cwd,
          out.options
        )
        expect(result.exitCode).toBe(0)
        expect(out.output()).toContain('denied')
        expect(received).not.toHaveBeenCalled()
      } finally {
        server.close()
      }
    })

    it('user runs a verbose command when MXC streams both pipes, then the last bytes arrive before completion', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-stream-')
      await writeFile(
        join(cwd, 'output.cjs'),
        "process.stdout.write('x'.repeat(131072)+'stdout-end');process.stderr.write('y'.repeat(131072)+'stderr-end')"
      )
      const out = capture()
      const result = await createLocalBashOperations({ sandbox: 'mxc' }).exec(
        'node output.cjs',
        cwd,
        out.options
      )
      expect(result.exitCode).toBe(0)
      expect(out.output()).toContain('stdout-end')
      expect(out.output()).toContain('stderr-end')
    })

    it('user stops a command when a child is active, then termination settles and the workspace can be released', async () => {
      const cwd = await createTemporaryWorkspace('mico-mxc-stop-')
      const ops = createLocalBashOperations({ sandbox: 'mxc' })
      await writeFile(
        join(cwd, 'wait.cjs'),
        [
          "if (process.argv[2] === 'child') {",
          "  console.log(process.ppid + ',' + process.pid)",
          '  setTimeout(() => {}, 15000)',
          '} else {',
          "  require('node:child_process').spawn(process.execPath, [__filename, 'child'], { stdio: 'inherit' })",
          '}'
        ].join('\n')
      )
      const controller = new AbortController()
      const out = capture()
      const pending = ops.exec('node wait.cjs', cwd, {
        ...out.options,
        signal: controller.signal,
        onStdout: (chunk) => {
          out.options.onStdout(chunk)
          if (out.output().includes('\n')) controller.abort(new Error('User cancelled'))
        }
      })
      await expect(pending).rejects.toThrow('User cancelled')
      expect(out.output().trim()).toMatch(/^\d+,\d+$/)
      const [parent, child] = out.output().trim().split(',').map(Number)
      // Wait for Windows to reap both descendants after the MXC job is terminated.
      await vi.waitFor(() => {
        expect(() => process.kill(parent, 0)).toThrow(/ESRCH/)
        expect(() => process.kill(child, 0)).toThrow(/ESRCH/)
      })
      const result = await ops.exec('node wait.cjs', cwd, { ...out.options, timeoutMs: 300 })
      expect(result.timedOut).toBe(true)
    })
  })
})
