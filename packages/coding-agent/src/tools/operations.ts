import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions
} from 'node:child_process'
import { once } from 'node:events'
import { constants, existsSync, realpathSync } from 'node:fs'
import { access, mkdir, open, readFile, stat, writeFile, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { rgPath } from '@vscode/ripgrep'

import { MAX_READ_BYTES } from './contract'

const MAX_SEARCH_OUTPUT_BYTES = 1024 * 1024
const SEARCH_TIMEOUT_MS = 30_000
const SIGTERM_GRACE_MS = 500
const FORCE_KILL_DEADLINE_MS = 5_000

type ReadWindowResult = {
  text: string
  linesReturned: number
  hasMore: boolean
  nextOffset?: number
}

type ReadOperations = {
  readWindow(
    targetPath: string,
    offset: number,
    limit: number,
    signal: AbortSignal,
    revalidate?: () => Promise<void>
  ): Promise<ReadWindowResult>
}

type WriteOperations = {
  exists(targetPath: string): Promise<boolean>
  mkdir(dirPath: string): Promise<void>
  writeFile(targetPath: string, content: string): Promise<void>
}

type EditOperations = {
  readFile(targetPath: string): Promise<string>
  writeFile(targetPath: string, content: string): Promise<void>
}

type BashExecOptions = {
  timeoutMs: number
  signal: AbortSignal
  onStdout: (text: string) => void
  onStderr: (text: string) => void
}

type BashExecResult = {
  exitCode: number | null
  timedOut: boolean
}

type BashOperations = {
  exec(command: string, cwd: string, options: BashExecOptions): Promise<BashExecResult>
}

type SearchOperations = {
  runRipgrep(args: readonly string[], cwd: string, signal: AbortSignal): Promise<string[]>
  isDirectory(targetPath: string): Promise<boolean>
}

type WorkspaceOperations = {
  read?: ReadOperations
  write?: WriteOperations
  edit?: EditOperations
  bash?: BashOperations
  search?: SearchOperations
}

function countReturnedLines(text: string): number {
  if (text.length === 0) return 0
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text
  if (normalized.length === 0) return 1
  let lines = 1
  for (let index = 0; index < normalized.length; index++) {
    if (normalized.charCodeAt(index) === 10) lines++
  }
  return lines
}

function decodeWindow(
  buffer: Buffer,
  end: number,
  offset: number,
  next?: number
): ReadWindowResult {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: offset !== 1 }).decode(
      buffer.subarray(0, end)
    )
  } catch {
    throw new Error('Selected lines are not valid UTF-8 text.')
  }
  if (next === undefined) {
    return {
      text,
      linesReturned: countReturnedLines(text),
      hasMore: false
    }
  }
  return {
    text,
    linesReturned: Math.max(0, next - offset),
    hasMore: true,
    nextOffset: next
  }
}

/** Scan for the requested offset without retaining skipped bytes or decoding partial lines. */
async function readFileHandleWindow(
  file: FileHandle,
  offset: number,
  limit: number,
  signal: AbortSignal
): Promise<ReadWindowResult> {
  const stats = await file.stat()
  if (!stats.isFile()) throw new Error('Read requires a regular UTF-8 text file.')
  const buffer = Buffer.alloc(Math.min(stats.size, MAX_READ_BYTES + 1))
  let position = 0
  let line = 1
  let used = 0
  let lastBreak = -1
  while (position < stats.size && used < buffer.length) {
    if (position) signal.throwIfAborted()
    const length = Math.min(stats.size - position, buffer.length - used)
    const { bytesRead } = await file.read(buffer, used, length, position)
    if (!bytesRead) break
    position += bytesRead
    let cursor = used
    used += bytesRead
    if (line < offset) {
      const chunk = buffer.subarray(0, used)
      while (line < offset && cursor < used) {
        const next = chunk.indexOf(10, cursor)
        if (next === -1) {
          cursor = used
          break
        }
        line++
        cursor = next + 1
      }
      buffer.copyWithin(0, cursor, used)
      used -= cursor
      cursor = 0
    }
    const window = buffer.subarray(0, used)
    while (cursor < used) {
      const next = window.indexOf(10, cursor)
      if (next === -1) break
      lastBreak = next
      line++
      if (line - offset === limit) return decodeWindow(buffer, next, offset, line)
      cursor = next + 1
    }
  }
  if (line < offset) throw new Error(`Offset ${offset} is beyond the end of the file.`)
  if (used <= MAX_READ_BYTES) return decodeWindow(buffer, used, offset)
  if (lastBreak < 0)
    throw new Error(
      `Line ${offset} exceeds the ${MAX_READ_BYTES / 1024} KiB read limit. Use offset=${offset + 1} to skip it.`
    )
  return decodeWindow(buffer, lastBreak, offset, line)
}

const defaultReadOperations: ReadOperations = {
  async readWindow(targetPath, offset, limit, signal, revalidate) {
    signal.throwIfAborted()
    const file = await open(targetPath, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      await revalidate?.()
      return await readFileHandleWindow(file, offset, limit, signal)
    } finally {
      await file.close()
    }
  }
}

const defaultWriteOperations: WriteOperations = {
  async exists(targetPath) {
    try {
      await access(targetPath)
      return true
    } catch {
      return false
    }
  },
  async mkdir(dirPath) {
    await mkdir(dirPath, { recursive: true })
  },
  async writeFile(targetPath, content) {
    await writeFile(targetPath, content, 'utf8')
  }
}

const defaultEditOperations: EditOperations = {
  readFile: (targetPath) => readFile(targetPath, 'utf8'),
  writeFile: (targetPath, content) => writeFile(targetPath, content, 'utf8')
}

type ShellConfig = { executable: string; arguments: string[] }

/**
 * Pi treats shell selection as an operating-system concern, not a model concern.
 * We keep the same principle in a much smaller form: prefer a real bash on Windows
 * (Git Bash is the usual installation), then fall back to cmd; Unix uses the user's
 * shell. The tool contract stays one command string on every platform.
 */
function getShellConfig(): ShellConfig {
  if (process.platform !== 'win32')
    return { executable: process.env.SHELL ?? '/bin/sh', arguments: ['-lc'] }

  const gitBashPaths = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter((directory): directory is string => Boolean(directory))
    .map((directory) => join(directory, 'Git', 'bin', 'bash.exe'))
  const gitBash = gitBashPaths.find(existsSync)
  if (gitBash) return { executable: gitBash, arguments: ['-lc'] }

  return { executable: process.env.ComSpec ?? 'cmd.exe', arguments: ['/d', '/s', '/c'] }
}

/** A kill that never confirms must not hang cancellation or retain listeners. */
function boundedExit(child: ChildProcess, deadlineMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      child.removeListener('exit', finish)
      child.removeListener('error', finish)
      resolve()
    }
    const timer = setTimeout(finish, deadlineMs)
    timer.unref()
    child.once('exit', finish)
    child.once('error', finish)
  })
}

function sendProcessGroupSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid !== undefined) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Fall back to signaling the direct child if process-group signaling fails.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Process has already exited.
  }
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Terminates the entire spawned process tree so background subshells never leak
 * as orphans. On Unix, spawning with `detached: true` assigns the child its own
 * process group (`-pid`), allowing group-wide SIGTERM with SIGKILL escalation.
 */
async function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) {
    try {
      await once(child, 'spawn')
    } catch {
      return
    }
  }
  const pid = child.pid
  if (process.platform !== 'win32') {
    const exited = boundedExit(child, SIGTERM_GRACE_MS)
    sendProcessGroupSignal(child, 'SIGTERM')
    await exited
    const directAlive = child.exitCode === null && child.signalCode === null
    const groupAlive = pid !== undefined && isProcessGroupAlive(pid)
    if (directAlive || groupAlive) {
      const killed = directAlive ? boundedExit(child, FORCE_KILL_DEADLINE_MS) : Promise.resolve()
      sendProcessGroupSignal(child, 'SIGKILL')
      await killed
    }
    return
  }

  const exited = boundedExit(child, FORCE_KILL_DEADLINE_MS)
  const killer = spawn('taskkill.exe', ['/f', '/t', '/pid', String(pid)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  await boundedExit(killer, FORCE_KILL_DEADLINE_MS)
  if (killer.exitCode !== 0 && child.exitCode === null && child.signalCode === null) child.kill()
  // taskkill can exit while TerminateProcess is still releasing the target's cwd.
  await exited
}

type LocalBashSandboxMode = 'none' | 'seatbelt'

type LocalBashProcessSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

type LocalBashOperationsOptions = {
  /**
   * Optional OS-level write containment. `'seatbelt'` wraps commands on macOS with
   * `/usr/bin/sandbox-exec`, permitting writes only inside `cwd` and system temp folders
   * while denying writes to protected hook/config directories (`.git`, `.husky`, `.mico`, etc.).
   */
  sandbox?: LocalBashSandboxMode
  /** Optional process spawner override for deterministic testing. */
  spawnProcess?: LocalBashProcessSpawner
}

let cachedSeatbeltAvailable: boolean | undefined

/**
 * Checks whether macOS Seatbelt (`sandbox-exec`) can initialize in the current process.
 * Returns false on non-macOS platforms or when already nested inside an outer XNU Seatbelt sandbox.
 */
function isSeatbeltAvailable(): boolean {
  if (process.platform !== 'darwin' || !existsSync(MACOS_SANDBOX_EXEC)) return false
  if (cachedSeatbeltAvailable !== undefined) return cachedSeatbeltAvailable
  try {
    const probe = spawnSync(
      MACOS_SANDBOX_EXEC,
      ['-p', '(version 1)(allow default)', '/usr/bin/true'],
      { stdio: 'ignore', timeout: 2_000 }
    )
    cachedSeatbeltAvailable = probe.status === 0
  } catch {
    cachedSeatbeltAvailable = false
  }
  return cachedSeatbeltAvailable
}

const MACOS_SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const SEATBELT_PROTECTED_SUBPATHS = [
  '.git',
  '.husky',
  '.github',
  '.mico',
  '.claude',
  '.vscode',
  '.cursor',
  '.codex',
  '.pi',
  '.agents',
  '.gemini'
] as const
const SEATBELT_PROTECTED_FILES = [
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.gitmodules',
  '.env',
  '.envrc',
  'AGENTS.md',
  'CLAUDE.md'
] as const

function escapeSbplString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

function buildSeatbeltProfile(cwd: string): string {
  let canonicalCwd = resolve(cwd)
  try {
    canonicalCwd = realpathSync(canonicalCwd)
  } catch {
    // Keep resolved lexical path if realpath fails.
  }
  const escapedCwd = escapeSbplString(canonicalCwd)
  const denySubpaths = SEATBELT_PROTECTED_SUBPATHS.map(
    (sub) => `  (subpath "${escapedCwd}/${sub}")`
  ).join('\n')
  const denyLiterals = SEATBELT_PROTECTED_FILES.map(
    (file) => `  (literal "${escapedCwd}/${file}")`
  ).join('\n')

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    `  (subpath "${escapedCwd}")`,
    '  (subpath "/tmp")',
    '  (subpath "/private/tmp")',
    '  (subpath "/var/folders")',
    '  (subpath "/private/var/folders")',
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/ptmx")',
    ')',
    '(deny file-write*',
    denySubpaths,
    denyLiterals,
    ')'
  ].join('\n')
}

function createLocalBashOperations(options: LocalBashOperationsOptions = {}): BashOperations {
  const spawnFn = options.spawnProcess ?? spawn
  const useSeatbelt =
    options.sandbox === 'seatbelt' && (options.spawnProcess !== undefined || isSeatbeltAvailable())

  return {
    exec(command, cwd, { timeoutMs, signal, onStdout, onStderr }) {
      return new Promise((resolvePromise, reject) => {
        if (signal.aborted) return reject(new Error('Command aborted'))
        const shell = getShellConfig()
        const spawnExecutable = useSeatbelt ? MACOS_SANDBOX_EXEC : shell.executable
        const spawnArgs = useSeatbelt
          ? ['-p', buildSeatbeltProfile(cwd), shell.executable, ...shell.arguments, command]
          : [...shell.arguments, command]
        const child = spawnFn(spawnExecutable, spawnArgs, {
          cwd,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        })
        let sawSandboxDenial = false

        let aborted = false
        let timedOut = false
        let settled = false
        let termination: Promise<void> | undefined
        const terminate = () => (termination ??= terminateProcessTree(child))

        const stop = () => {
          if (settled || aborted || timedOut) return
          aborted = true
          void terminate().then(() => settle(() => reject(new Error('Command aborted'))))
        }

        const timeout = setTimeout(() => {
          if (settled || aborted || timedOut) return
          timedOut = true
          void terminate().then(() =>
            settle(() => resolvePromise({ exitCode: null, timedOut: true }))
          )
        }, timeoutMs)

        const stdoutPipe = child.stdout
        const stderrPipe = child.stderr
        if (!stdoutPipe || !stderrPipe) {
          clearTimeout(timeout)
          return reject(new Error('Failed to open child process stdio pipes'))
        }

        const stdoutDecoder = new TextDecoder()
        stdoutPipe.on('data', (chunk: Buffer) => {
          if (settled) return
          const text = stdoutDecoder.decode(chunk, { stream: true })
          if (text) onStdout(text)
        })
        stdoutPipe.once('end', () => {
          if (settled) return
          const text = stdoutDecoder.decode()
          if (text) onStdout(text)
        })

        const stderrDecoder = new TextDecoder()
        stderrPipe.on('data', (chunk: Buffer) => {
          if (settled) return
          const text = stderrDecoder.decode(chunk, { stream: true })
          if (text) {
            if (useSeatbelt && /Operation not permitted/i.test(text)) sawSandboxDenial = true
            onStderr(text)
          }
        })
        stderrPipe.once('end', () => {
          if (settled) return
          const text = stderrDecoder.decode()
          if (text) {
            if (useSeatbelt && /Operation not permitted/i.test(text)) sawSandboxDenial = true
            onStderr(text)
          }
        })

        child.once('error', (error) => {
          settle(() => reject(error))
        })

        child.once('close', (exitCode) => {
          if (aborted || timedOut) return
          if (useSeatbelt && exitCode !== 0 && sawSandboxDenial) {
            onStderr(
              '\n[Sandbox notice: macOS Seatbelt blocked a write outside the workspace or to a protected repository path.]\n'
            )
          }
          settle(() => resolvePromise({ exitCode, timedOut: false }))
        })

        signal.addEventListener('abort', stop, { once: true })

        /** A cancelled turn must not wait for inherited pipe handles to close. */
        function settle(action: () => void): void {
          if (settled) return
          settled = true
          clearTimeout(timeout)
          signal.removeEventListener('abort', stop)
          action()
        }
      })
    }
  }
}

const defaultSearchOperations: SearchOperations = {
  async runRipgrep(args, cwd, signal) {
    signal.throwIfAborted()
    // Executables must live outside Electron's ASAR archive.
    const executable = rgPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
    const output = await new Promise<string>((resolve, reject) => {
      execFile(
        executable,
        ['--no-config', '--color', 'never', '--no-follow', ...args],
        {
          cwd,
          signal,
          windowsHide: true,
          timeout: SEARCH_TIMEOUT_MS,
          maxBuffer: MAX_SEARCH_OUTPUT_BYTES,
          encoding: 'utf8'
        },
        (error, stdout, stderr) => {
          if (error && error.code !== 1) {
            reject(
              new Error(
                `Search failed: ${stderr.trim() || error.message}. Narrow the path or pattern and retry.`
              )
            )
          } else resolve(stdout)
        }
      )
    })
    return output.trimEnd() ? output.trimEnd().split(/\r?\n/) : []
  },
  async isDirectory(targetPath) {
    return (await stat(targetPath)).isDirectory()
  }
}

export {
  buildSeatbeltProfile,
  createLocalBashOperations,
  isSeatbeltAvailable,
  defaultEditOperations,
  defaultReadOperations,
  defaultSearchOperations,
  defaultWriteOperations,
  type BashExecOptions,
  type BashExecResult,
  type BashOperations,
  type LocalBashOperationsOptions,
  type LocalBashSandboxMode,
  type EditOperations,
  type ReadOperations,
  type ReadWindowResult,
  type SearchOperations,
  type WorkspaceOperations,
  type WriteOperations
}
