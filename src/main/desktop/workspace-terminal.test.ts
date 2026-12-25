import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TERMINAL_SCROLLBACK_MAX_CHARS, type TerminalEvent } from '@shared/ipc/schemas/terminal'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  MAX_TERMINALS_PER_PROJECT,
  MAX_TOTAL_TERMINALS,
  OUTPUT_FLUSH_INTERVAL_MS,
  OUTPUT_FLUSH_MAX_CHARS,
  type TerminalProcessHandle,
  type TerminalProcessSpawnInput,
  WorkspaceTerminalManager
} from './workspace-terminal'

type FakeProcess = {
  readonly input: TerminalProcessSpawnInput
  readonly writes: string[]
  readonly resizes: Array<{ readonly cols: number; readonly rows: number }>
  readonly handle: TerminalProcessHandle
  readonly emitData: (chunk: string) => void
  readonly emitExit: (exitCode: number | null) => void
  killCount: number
}

function createFakeProcessHarness() {
  const processes: FakeProcess[] = []

  const processFactory = (input: TerminalProcessSpawnInput): TerminalProcessHandle => {
    const dataListeners = new Set<(chunk: string) => void>()
    const exitListeners = new Set<(exitCode: number | null) => void>()
    const writes: string[] = []
    const resizes: Array<{ readonly cols: number; readonly rows: number }> = []

    const fake: FakeProcess = {
      input,
      writes,
      resizes,
      killCount: 0,
      emitData: (chunk) => {
        for (const listener of Array.from(dataListeners)) listener(chunk)
      },
      emitExit: (exitCode) => {
        for (const listener of Array.from(exitListeners)) listener(exitCode)
      },
      handle: {
        write: (data) => {
          writes.push(data)
        },
        resize: (cols, rows) => {
          resizes.push({ cols, rows })
        },
        kill: () => {
          fake.killCount += 1
        },
        onData: (listener) => {
          dataListeners.add(listener)
          return () => {
            dataListeners.delete(listener)
          }
        },
        onExit: (listener) => {
          exitListeners.add(listener)
          return () => {
            exitListeners.delete(listener)
          }
        }
      }
    }

    processes.push(fake)
    return fake.handle
  }

  return { processes, processFactory }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('WorkspaceTerminalManager', () => {
  it('user creates workspace terminals when names are omitted or supplied, then sessions auto-name sequentially and sanitize env', () => {
    const { processes, processFactory } = createFakeProcessHarness()
    let nextId = 1
    let currentTime = 1_000
    const manager = new WorkspaceTerminalManager({
      processFactory,
      platform: 'darwin',
      env: {
        PATH: '/usr/bin:/bin',
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_NO_ATTACH_CONSOLE: 'true',
        TERM: 'dumb'
      },
      createId: () => `term-${nextId++}`,
      now: () => currentTime++
    })

    const first = manager.create({ projectId: 'project-a', cwd: '/workspaces/a' })
    const second = manager.create({ projectId: 'project-a', cwd: '/workspaces/a' })
    const custom = manager.create({
      projectId: 'project-a',
      cwd: '/workspaces/a',
      name: 'Dev Server',
      cols: 120,
      rows: 40
    })
    const other = manager.create({ projectId: 'project-b', cwd: '/workspaces/b' })

    expect(first.session).toEqual({
      id: 'term-1',
      projectId: 'project-a',
      name: 'Terminal 1',
      status: 'connected',
      exitCode: null,
      createdAt: 1_000
    })
    expect(second.session.name).toBe('Terminal 2')
    expect(custom.session.name).toBe('Dev Server')
    expect(other.session.name).toBe('Terminal 1')

    expect(processes[0]?.input.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(processes[0]?.input.env.ELECTRON_NO_ATTACH_CONSOLE).toBeUndefined()
    expect(processes[0]?.input.env.TERM).toBe('xterm-256color')
    expect(processes[0]?.input.env.COLORTERM).toBe('truecolor')
    expect(processes[0]?.input.env.LANG).toBe('en_US.UTF-8')
    expect(processes[2]?.input.cols).toBe(120)
    expect(processes[2]?.input.rows).toBe(40)

    manager.kill(first.session.id)
    const reused = manager.create({ projectId: 'project-a', cwd: '/workspaces/a' })
    expect(reused.session.name).toBe('Terminal 1')
    expect(manager.list('project-a').map((session) => session.name)).toEqual([
      'Terminal 2',
      'Dev Server',
      'Terminal 1'
    ])
    expect(manager.list('project-b').map((session) => session.id)).toEqual(['term-4'])
  })

  it('user receives terminal output when chunks burst within 16 ms, then events batch and flush before exit or at 16 KiB', () => {
    vi.useFakeTimers()
    const { processes, processFactory } = createFakeProcessHarness()
    const manager = new WorkspaceTerminalManager({
      processFactory,
      platform: 'darwin',
      createId: () => 'term-batch'
    })
    const events: TerminalEvent[] = []
    manager.subscribe((event) => events.push(event))

    manager.create({ projectId: 'project-a', cwd: '/workspaces/a' })
    const proc = processes[0]!

    proc.emitData('hello ')
    proc.emitData('world')
    expect(events).toEqual([])

    vi.advanceTimersByTime(OUTPUT_FLUSH_INTERVAL_MS - 1)
    expect(events).toEqual([])

    vi.advanceTimersByTime(1)
    expect(events).toEqual([{ type: 'data', sessionId: 'term-batch', data: 'hello world' }])

    const bigChunk = 'x'.repeat(OUTPUT_FLUSH_MAX_CHARS)
    proc.emitData(bigChunk)
    expect(events).toHaveLength(2)
    expect(events[1]).toEqual({ type: 'data', sessionId: 'term-batch', data: bigChunk })

    proc.emitData('goodbye\n')
    proc.emitExit(0)
    expect(events.slice(2)).toEqual([
      { type: 'data', sessionId: 'term-batch', data: 'goodbye\n' },
      { type: 'exit', sessionId: 'term-batch', exitCode: 0 }
    ])
    expect(manager.attach('term-batch').session).toMatchObject({
      status: 'exited',
      exitCode: 0
    })
  })

  it('user reattaches when terminal output exceeds 100 KiB, then scrollback keeps the newest 100 KiB', () => {
    const { processes, processFactory } = createFakeProcessHarness()
    const manager = new WorkspaceTerminalManager({
      processFactory,
      platform: 'darwin',
      createId: () => 'term-scroll'
    })

    manager.create({ projectId: 'project-a', cwd: '/workspaces/a' })
    const proc = processes[0]!

    proc.emitData('A'.repeat(60_000))
    proc.emitData('B'.repeat(60_000))

    const attached = manager.attach('term-scroll')
    expect(attached.scrollback.length).toBe(TERMINAL_SCROLLBACK_MAX_CHARS)
    expect(attached.scrollback.startsWith('A'.repeat(40_000))).toBe(true)
    expect(attached.scrollback.endsWith('B'.repeat(60_000))).toBe(true)

    expect(() => manager.attach('missing-id')).toThrow('Terminal session not found.')
  })

  it('user writes, resizes, restarts, and kills a terminal when working in a pane, then each transition isolates old processes', () => {
    vi.useFakeTimers()
    const { processes, processFactory } = createFakeProcessHarness()
    const manager = new WorkspaceTerminalManager({
      processFactory,
      platform: 'darwin',
      createId: () => 'term-life'
    })
    const events: TerminalEvent[] = []
    manager.subscribe((event) => events.push(event))

    manager.create({ projectId: 'project-a', cwd: '/workspaces/a', cols: 80, rows: 24 })
    const firstProc = processes[0]!

    manager.write('term-life', 'ls -la\n')
    manager.resize('term-life', 140, 48)
    expect(firstProc.writes).toEqual(['ls -la\n'])
    expect(firstProc.resizes).toEqual([{ cols: 140, rows: 48 }])

    firstProc.emitData('before restart\n')
    const restarted = manager.restart('term-life')
    expect(firstProc.killCount).toBe(1)
    expect(restarted).toEqual({
      session: expect.objectContaining({
        id: 'term-life',
        projectId: 'project-a',
        name: 'Terminal 1',
        status: 'connected',
        exitCode: null
      }),
      scrollback: ''
    })

    const secondProc = processes[1]!
    expect(secondProc.input.cols).toBe(140)
    expect(secondProc.input.rows).toBe(48)

    // Late callbacks from the killed process must never leak into the restarted session.
    firstProc.emitData('stale data')
    firstProc.emitExit(137)
    vi.advanceTimersByTime(OUTPUT_FLUSH_INTERVAL_MS * 2)
    expect(events).toEqual([])
    expect(manager.attach('term-life').session.status).toBe('connected')

    manager.kill('term-life')
    expect(secondProc.killCount).toBe(1)
    expect(manager.list('project-a')).toEqual([])
    expect(() => manager.write('term-life', 'echo hi\n')).toThrow('Terminal session not found.')
  })

  it('user opens terminals when per-project or total caps are reached, then creation rejects cleanly', () => {
    const { processFactory } = createFakeProcessHarness()
    let index = 1
    const manager = new WorkspaceTerminalManager({
      processFactory,
      platform: 'darwin',
      createId: () => `term-${index++}`
    })

    for (let count = 0; count < MAX_TERMINALS_PER_PROJECT; count += 1) {
      manager.create({ projectId: 'project-1', cwd: '/workspaces/1' })
    }
    expect(() => manager.create({ projectId: 'project-1', cwd: '/workspaces/1' })).toThrow(
      `Maximum of ${MAX_TERMINALS_PER_PROJECT} terminals reached for this workspace.`
    )

    for (let count = 0; count < MAX_TOTAL_TERMINALS - MAX_TERMINALS_PER_PROJECT; count += 1) {
      manager.create({ projectId: 'project-2', cwd: '/workspaces/2' })
    }
    expect(() => manager.create({ projectId: 'project-3', cwd: '/workspaces/3' })).toThrow(
      `Maximum of ${MAX_TOTAL_TERMINALS} active terminals reached.`
    )
  })

  it('user quits the app when terminals have buffered output, then dispose terminates every process and drops pending timers', () => {
    vi.useFakeTimers()
    const { processes, processFactory } = createFakeProcessHarness()
    let index = 1
    const manager = new WorkspaceTerminalManager({
      processFactory,
      platform: 'darwin',
      createId: () => `term-${index++}`
    })
    const events: TerminalEvent[] = []
    manager.subscribe((event) => events.push(event))

    manager.create({ projectId: 'project-a', cwd: '/workspaces/a' })
    manager.create({ projectId: 'project-b', cwd: '/workspaces/b' })
    processes[0]?.emitData('buffered before quit')

    manager.dispose()
    vi.advanceTimersByTime(OUTPUT_FLUSH_INTERVAL_MS * 4)

    expect(processes[0]?.killCount).toBe(1)
    expect(processes[1]?.killCount).toBe(1)
    expect(events).toEqual([])
    expect(manager.list('project-a')).toEqual([])
    expect(() => manager.create({ projectId: 'project-a', cwd: '/workspaces/a' })).toThrow(
      'Terminal manager has been disposed.'
    )
  })

  it('user passes an invalid working directory when creating a terminal, then creation fails before spawning', () => {
    const { processes, processFactory } = createFakeProcessHarness()
    const manager = new WorkspaceTerminalManager({
      processFactory,
      platform: 'darwin'
    })

    expect(() => manager.create({ projectId: 'project-a', cwd: '' })).toThrow(
      'Terminal working directory must be a valid absolute path.'
    )
    expect(() => manager.create({ projectId: 'project-a', cwd: '../escape' })).toThrow(
      'Terminal working directory must be a valid absolute path.'
    )
    expect(() => manager.create({ projectId: 'project-a', cwd: '/tmp/bad\0path' })).toThrow(
      'Terminal working directory must be a valid absolute path.'
    )
    expect(processes).toHaveLength(0)
  })

  it.runIf(process.platform === 'win32')(
    'user resizes a Windows shell when connected, then PowerShell sees the new console dimensions',
    async () => {
      const manager = new WorkspaceTerminalManager()
      try {
        const { session } = manager.create({ projectId: 'win', cwd: tmpdir(), cols: 80, rows: 24 })
        const exited = Promise.withResolvers<number | null>()
        manager.subscribe((event) => {
          if (event.sessionId === session.id && event.type === 'exit')
            exited.resolve(event.exitCode)
        })
        manager.resize(session.id, 112, 37)
        manager.write(
          session.id,
          "[Console]::WriteLine(('size-{0}x{1}' -f [Console]::WindowWidth,[Console]::WindowHeight));exit 0\r"
        )
        expect(await exited.promise).toBe(0)
        expect(manager.attach(session.id).scrollback).toContain('size-112x37')
      } finally {
        manager.dispose()
      }
    },
    15000
  )

  it.skipIf(process.platform === 'win32')(
    'user runs a shell in a real POSIX PTY when echoing and resizing, then live output reflects TIOCSWINSZ and clean exit',
    async () => {
      const workspaceDir = await mkdtemp(join(tmpdir(), 'mico-pty-smoke-'))
      const manager = new WorkspaceTerminalManager({
        shell: '/bin/sh',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: workspaceDir
        }
      })

      try {
        const created = manager.create({
          projectId: 'project-live',
          cwd: workspaceDir,
          cols: 80,
          rows: 24
        })
        const markerReceived = Promise.withResolvers<string>()
        const exited = Promise.withResolvers<number | null>()
        let output = ''

        manager.subscribe((event) => {
          if (event.sessionId !== created.session.id) return
          if (event.type === 'data') {
            output += event.data
            if (output.includes('MICO_PTY_ALIVE:40 120')) {
              markerReceived.resolve(output)
            }
            return
          }
          exited.resolve(event.exitCode)
        })

        manager.resize(created.session.id, 120, 40)
        manager.write(created.session.id, 'printf "MICO_PTY_ALIVE:%s\\n" "$(stty size)"\nexit 0\n')

        const received = await markerReceived.promise
        expect(received).toContain('MICO_PTY_ALIVE:40 120')

        const exitCode = await exited.promise
        expect(exitCode).toBe(0)
        expect(manager.attach(created.session.id).scrollback).toContain('MICO_PTY_ALIVE:40 120')

        const killedSession = manager.create({
          projectId: 'project-live',
          cwd: workspaceDir
        })
        manager.kill(killedSession.session.id)
        expect(manager.list('project-live').map((item) => item.id)).toEqual([created.session.id])
      } finally {
        manager.dispose()
        await rm(workspaceDir, { recursive: true, force: true })
      }
    },
    15_000
  )
})
