import { realpath } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createBashTool } from './bash-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

describe('bash tool', () => {
  const commandCleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    await Promise.all(commandCleanups.splice(0).map((cleanup) => cleanup()))
    vi.useRealTimers()
    await removeTemporaryPaths()
  })

  async function createContext() {
    const cwd = await createTemporaryWorkspace('mico-bash-tool-')
    return { cwd, toolCallId: 'bash', signal: new AbortController().signal }
  }

  async function createStreamingContext() {
    const cwd = await createTemporaryWorkspace('mico-bash-tool-')
    const controller = new AbortController()
    const deltas: Array<{ stream: string; delta: string }> = []
    return {
      cwd,
      toolCallId: 'bash',
      signal: controller.signal,
      controller,
      deltas,
      onOutputDelta: (delta: { stream: string; delta: string }) => {
        deltas.push(delta)
      }
    }
  }

  it('user commands run when executed, then they start in the session cwd', async () => {
    const context = await createContext()
    const command = 'node -e "console.log(process.cwd())"'

    const result = await createBashTool().execute({ command }, context)

    expect(result.output.trim()).toBe(await realpath(context.cwd))
  })

  it('user sees output while the command still runs when it writes both streams, then each delta arrives before completion', async () => {
    const context = await createStreamingContext()
    // The command stays alive after writing so settling the promise cannot race
    // the deltas: any delta observed here arrived while the command still ran.
    let settled = false
    const observed = Promise.withResolvers<void>()
    const collect = context.onOutputDelta
    context.onOutputDelta = (delta) => {
      collect(delta)
      if (
        context.deltas.some((part) => part.stream === 'stdout' && part.delta === 'out') &&
        context.deltas.some((part) => part.stream === 'stderr' && part.delta === 'err')
      )
        observed.resolve()
    }
    const pending = createBashTool()
      .execute(
        {
          command:
            "node -e \"process.stdout.write('out'); process.stderr.write('err'); setTimeout(() => {}, 30000)\""
        },
        context
      )
      .then(
        (result) => {
          settled = true
          return result
        },
        (error) => {
          settled = true
          throw error
        }
      )

    const drained = pending.catch(() => undefined)
    const cleanup = async () => {
      context.controller.abort()
      await drained
    }
    commandCleanups.push(cleanup)
    try {
      await Promise.race([observed.promise, pending])
      expect(context.deltas).toEqual(
        expect.arrayContaining([
          { stream: 'stdout', delta: 'out' },
          { stream: 'stderr', delta: 'err' }
        ])
      )
      expect(settled).toBe(false)
      context.controller.abort()
      await expect(pending).rejects.toThrow('Command aborted')
    } finally {
      await cleanup()
    }
  })

  it('user watches command progress when output streams, then both streams arrive', async () => {
    const context = await createStreamingContext()
    const command = "node -e \"process.stdout.write('out'); process.stderr.write('err')\""

    const result = await createBashTool().execute({ command }, context)

    expect(context.deltas).toEqual(
      expect.arrayContaining([
        { stream: 'stdout', delta: 'out' },
        { stream: 'stderr', delta: 'err' }
      ])
    )
    expect(result.output).toContain('out')
    expect(result.output).toContain('err')
  })

  it('user inspects a long command log when it overflows, then both ends survive within the budget', async () => {
    const context = await createStreamingContext()
    const command = `node -e "process.stdout.write('begin:' + String.fromCodePoint(0x1f600).repeat(100000) + ':finished')"`
    const { output } = await createBashTool().execute({ command }, context)
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(256 * 1024)
    expect(output).toMatch(/^begin:.*truncated.*:finished$/s)
    expect(output).not.toContain('\uFFFD')
    const preview = context.deltas.map(({ delta }) => delta).join('')
    expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(256 * 1024)
    expect(preview).not.toContain('\uFFFD')
  })

  it('user diagnoses a failed command when it exits non-zero, then both streams and the code remain available', async () => {
    const context = await createContext()
    const command =
      "node -e \"console.log('Running project checks'); console.error('src/app.ts:12: Type mismatch'); process.exitCode = 7\""

    const result = createBashTool().execute({ command }, context)

    await expect(result).rejects.toThrow('Command exited with code 7')
    await expect(result).rejects.toThrow('Running project checks')
    await expect(result).rejects.toThrow('src/app.ts:12: Type mismatch')
  })

  it('user diagnoses a timeout when a command stalls, then its captured output remains available', async () => {
    const context = await createStreamingContext()
    const observed = Promise.withResolvers<void>()
    const collect = context.onOutputDelta
    context.onOutputDelta = (delta) => {
      collect(delta)
      if (
        context.deltas.some(
          (part) => part.stream === 'stdout' && part.delta.includes('Starting checks')
        ) &&
        context.deltas.some(
          (part) => part.stream === 'stderr' && part.delta.includes('Waiting for service')
        )
      )
        observed.resolve()
    }
    vi.useFakeTimers()
    const pending = createBashTool().execute(
      {
        command:
          "node -e \"console.log('Starting checks'); console.error('Waiting for service'); setInterval(() => {}, 1000)\"",
        timeout: 1000
      },
      context
    )
    const drained = pending.catch(() => undefined)
    const cleanup = async () => {
      context.controller.abort()
      await drained
    }
    commandCleanups.push(cleanup)
    try {
      await Promise.race([observed.promise, pending])
      await vi.advanceTimersByTimeAsync(1000)
      await expect(pending).rejects.toThrow('Command timed out after 1000 milliseconds')
      await expect(pending).rejects.toThrow('Starting checks')
      await expect(pending).rejects.toThrow('Waiting for service')
    } finally {
      await cleanup()
    }
  })

  it('user stops a running command when cancelling, then execution rejects with an abort error', async () => {
    const { cwd } = await createContext()
    const controller = new AbortController()
    const command =
      'node -e "process.stdout.write(JSON.stringify({ ready: true, pid: process.pid })); setTimeout(() => {}, 30000)"'
    let output = ''
    const ready = Promise.withResolvers<void>()
    const pending = createBashTool().execute(
      { command },
      {
        cwd,
        toolCallId: 'bash',
        signal: controller.signal,
        onOutputDelta: (delta) => {
          if (delta.stream !== 'stdout') return
          output += delta.delta
          if (output.endsWith('}')) ready.resolve()
        }
      }
    )
    const drained = pending.catch(() => undefined)
    const cleanup = async () => {
      controller.abort()
      await drained
    }
    commandCleanups.push(cleanup)
    try {
      await Promise.race([ready.promise, pending])
      const commandProcess: { ready: boolean; pid: number } = JSON.parse(output)
      expect(commandProcess.ready).toBe(true)
      controller.abort()
      await expect(pending).rejects.toThrow('Command aborted')
      await removeTemporaryPaths()
      expect(() => process.kill(commandProcess.pid, 0)).toThrow(/ESRCH/)
    } finally {
      await cleanup()
    }
  })

  it('user runs a command when completion succeeds, then structured bash details are returned', async () => {
    const context = await createContext()
    const result = await createBashTool().execute(
      { command: 'node -e "process.stdout.write(\'ok\')"' },
      context
    )

    expect(result.output).toBe('ok')
    expect(result.details).toMatchObject({
      exitCode: 0,
      timedOut: false,
      truncated: false
    })
    expect(result.details).toEqual(expect.objectContaining({ durationMs: expect.any(Number) }))
  })

  it('user runs Bash with pluggable operations when executing a command, then custom exec handles output and details', async () => {
    const context = await createStreamingContext()
    const tool = createBashTool({
      operations: {
        async exec(command, _cwd, { onStdout, onStderr }) {
          onStdout(`ran:${command}\n`)
          onStderr('warn\n')
          return { exitCode: 0, timedOut: false }
        }
      }
    })

    const result = await tool.execute({ command: 'echo test' }, context)
    expect(result.output).toBe('ran:echo test\nwarn\n')
    expect(result.details).toMatchObject({ exitCode: 0, timedOut: false, truncated: false })
    expect(context.deltas).toEqual([
      { stream: 'stdout', delta: 'ran:echo test\n' },
      { stream: 'stderr', delta: 'warn\n' }
    ])
  })

  it('user cancels a command with a background descendant when aborting, then the entire process group terminates', async () => {
    const { cwd } = await createContext()
    const controller = new AbortController()
    const command =
      "node -e \"const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }); process.on('SIGTERM', () => child.once('exit', () => process.exit(0))); process.stdout.write(JSON.stringify({ parent: process.pid, child: child.pid })); setTimeout(() => {}, 30000)\""
    let output = ''
    const ready = Promise.withResolvers<void>()
    let childPid: number | undefined

    const pending = createBashTool().execute(
      { command },
      {
        cwd,
        toolCallId: 'bash-tree',
        signal: controller.signal,
        onOutputDelta: (delta) => {
          if (delta.stream !== 'stdout') return
          output += delta.delta
          if (output.endsWith('}')) ready.resolve()
        }
      }
    )
    const drained = pending.catch(() => undefined)
    const cleanup = async () => {
      controller.abort()
      await drained
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {
          // Already terminated.
        }
      }
    }
    commandCleanups.push(cleanup)

    try {
      await Promise.race([ready.promise, pending])
      const pids: { parent: number; child: number } = JSON.parse(output)
      childPid = pids.child
      controller.abort()
      await expect(pending).rejects.toThrow('Command aborted')
      await removeTemporaryPaths()
      expect(() => process.kill(pids.parent, 0)).toThrow(/ESRCH/)
      expect(() => process.kill(pids.child, 0)).toThrow(/ESRCH/)
    } finally {
      await cleanup()
    }
  })

  it.each([
    ['ls -la', true],
    ['cat a.md && grep pattern b.md', true],
    ['git status', true],
    ['echo $(node script.js)', false],
    ['ls & node script.js', false],
    ['find . -exec node script.js {} +', false],
    ['git diff --output=changes.patch', false],
    ['rm -rf build/', false],
    ['ls; rm x', false],
    ['echo hi > f.txt', false],
    ['git push', false],
    ['ls |', false],
    ['node script.js', false]
  ])(
    'user submits %s when scheduling tools, then parallel execution eligibility is %s',
    (command, safe) => {
      expect(createBashTool().isConcurrencySafe({ command })).toBe(safe)
    }
  )
})
