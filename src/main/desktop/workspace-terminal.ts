import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { posix as posixPath, win32 as win32Path } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  TERMINAL_SCROLLBACK_MAX_CHARS,
  type TerminalAttachResponse,
  type TerminalEvent,
  type TerminalSessionStatus,
  type TerminalSessionSummary
} from '@shared/ipc/schemas/terminal'

import { sanitizeExternalAppEnv } from './external-apps'

const MAX_TERMINALS_PER_PROJECT = 8
const MAX_TOTAL_TERMINALS = 16
const DEFAULT_TERMINAL_COLS = 100
const DEFAULT_TERMINAL_ROWS = 30
const MIN_TERMINAL_COLS = 2
const MAX_TERMINAL_COLS = 400
const MIN_TERMINAL_ROWS = 1
const MAX_TERMINAL_ROWS = 200
const OUTPUT_FLUSH_INTERVAL_MS = 16
const OUTPUT_FLUSH_MAX_CHARS = 16_384
const PROCESS_KILL_ESCALATION_MS = 1_500

const POSIX_PTY_BRIDGE_SCRIPT = [
  'import base64, errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios',
  'shell_path = sys.argv[1]',
  'cwd = sys.argv[2]',
  'cols = max(2, min(400, int(sys.argv[3])))',
  'rows = max(1, min(200, int(sys.argv[4])))',
  'shell_args = sys.argv[5:]',
  'master_fd, slave_fd = pty.openpty()',
  'def set_winsize(fd, next_rows, next_cols):',
  '    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", next_rows, next_cols, 0, 0))',
  'set_winsize(master_fd, rows, cols)',
  'def setup_child():',
  '    os.setsid()',
  '    try:',
  '        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)',
  '    except OSError:',
  '        pass',
  'try:',
  '    proc = subprocess.Popen([shell_path] + shell_args, cwd=cwd, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, close_fds=True, preexec_fn=setup_child)',
  'finally:',
  '    os.close(slave_fd)',
  'os.set_blocking(master_fd, False)',
  'stdin_fd = sys.stdin.fileno()',
  'stdout_fd = sys.stdout.fileno()',
  'os.set_blocking(stdin_fd, False)',
  'terminating = False',
  'def handle_signal(_signum, _frame):',
  '    global terminating',
  '    terminating = True',
  'signal.signal(signal.SIGTERM, handle_signal)',
  'signal.signal(signal.SIGHUP, handle_signal)',
  'def terminate_child():',
  '    if proc.poll() is not None:',
  '        return',
  '    try:',
  '        os.killpg(proc.pid, signal.SIGTERM)',
  '    except OSError:',
  '        try:',
  '            proc.terminate()',
  '        except OSError:',
  '            pass',
  '    try:',
  '        proc.wait(timeout=0.5)',
  '        return',
  '    except subprocess.TimeoutExpired:',
  '        pass',
  '    try:',
  '        os.killpg(proc.pid, signal.SIGKILL)',
  '    except OSError:',
  '        try:',
  '            proc.kill()',
  '        except OSError:',
  '            pass',
  '    try:',
  '        proc.wait(timeout=0.5)',
  '    except subprocess.TimeoutExpired:',
  '        pass',
  'def write_stdout(data):',
  '    view = memoryview(data)',
  '    while view:',
  '        written = os.write(stdout_fd, view)',
  '        if written <= 0:',
  '            break',
  '        view = view[written:]',
  'stdin_buf = bytearray()',
  'pending_master = bytearray()',
  'stdin_open = True',
  'try:',
  '    while True:',
  '        if terminating:',
  '            terminate_child()',
  '            break',
  '        rlist = [master_fd]',
  '        if stdin_open:',
  '            rlist.append(stdin_fd)',
  '        wlist = [master_fd] if pending_master else []',
  '        timeout = 0.05 if proc.poll() is not None else 0.25',
  '        try:',
  '            readable, writable, _ = select.select(rlist, wlist, [], timeout)',
  '        except InterruptedError:',
  '            continue',
  '        except OSError:',
  '            break',
  '        if master_fd in writable and pending_master:',
  '            try:',
  '                written = os.write(master_fd, pending_master)',
  '                if written > 0:',
  '                    del pending_master[:written]',
  '            except BlockingIOError:',
  '                pass',
  '            except OSError:',
  '                pending_master.clear()',
  '        if master_fd in readable:',
  '            eof = False',
  '            for _ in range(4):',
  '                try:',
  '                    chunk = os.read(master_fd, 8192)',
  '                except BlockingIOError:',
  '                    break',
  '                except OSError as err:',
  '                    if err.errno in (errno.EAGAIN, errno.EWOULDBLOCK):',
  '                        break',
  '                    eof = True',
  '                    break',
  '                if not chunk:',
  '                    eof = True',
  '                    break',
  '                try:',
  '                    write_stdout(chunk)',
  '                except BrokenPipeError:',
  '                    terminate_child()',
  '                    eof = True',
  '                    break',
  '            if eof:',
  '                break',
  '        if stdin_open and stdin_fd in readable:',
  '            try:',
  '                raw = os.read(stdin_fd, 65536)',
  '            except BlockingIOError:',
  '                raw = None',
  '            except OSError:',
  '                raw = b""',
  '            if raw == b"":',
  '                stdin_open = False',
  '                terminate_child()',
  '                break',
  '            if raw:',
  '                stdin_buf.extend(raw)',
  '                while True:',
  '                    nl = stdin_buf.find(b"\\n")',
  '                    if nl == -1:',
  '                        break',
  '                    line = bytes(stdin_buf[:nl]).strip()',
  '                    del stdin_buf[:nl + 1]',
  '                    if not line:',
  '                        continue',
  '                    try:',
  '                        msg = json.loads(line.decode("utf-8"))',
  '                    except Exception:',
  '                        continue',
  '                    msg_type = msg.get("t")',
  '                    if msg_type == "i":',
  '                        encoded = msg.get("b")',
  '                        if isinstance(encoded, str):',
  '                            try:',
  '                                pending_master.extend(base64.b64decode(encoded))',
  '                            except Exception:',
  '                                pass',
  '                    elif msg_type == "r":',
  '                        next_cols = msg.get("c")',
  '                        next_rows = msg.get("r")',
  '                        if isinstance(next_cols, int) and isinstance(next_rows, int):',
  '                            clamped_cols = max(2, min(400, next_cols))',
  '                            clamped_rows = max(1, min(200, next_rows))',
  '                            try:',
  '                                set_winsize(master_fd, clamped_rows, clamped_cols)',
  '                            except OSError:',
  '                                pass',
  '                            try:',
  '                                os.killpg(proc.pid, signal.SIGWINCH)',
  '                            except OSError:',
  '                                pass',
  '        if proc.poll() is not None and not readable:',
  '            break',
  'finally:',
  '    try:',
  '        os.close(master_fd)',
  '    except OSError:',
  '        pass',
  'code = proc.poll()',
  'if code is None:',
  '    try:',
  '        code = proc.wait(timeout=0.5)',
  '    except subprocess.TimeoutExpired:',
  '        terminate_child()',
  '        code = proc.poll()',
  'if code is None:',
  '    sys.exit(0)',
  'sys.exit(code if code >= 0 else 128 + (-code))'
].join('\n')

type TerminalProcessSpawnInput = {
  readonly cwd: string
  readonly cols: number
  readonly rows: number
  readonly env: NodeJS.ProcessEnv
  readonly platform: NodeJS.Platform
  readonly shell?: string
}

type TerminalProcessHandle = {
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  kill: () => void
  onData: (listener: (chunk: string) => void) => () => void
  onExit: (listener: (exitCode: number | null) => void) => () => void
}

type TerminalProcessFactory = (input: TerminalProcessSpawnInput) => TerminalProcessHandle

type TerminalEventListener = (event: TerminalEvent) => void

type CreateTerminalSessionInput = {
  readonly projectId: string
  readonly cwd: string
  readonly name?: string
  readonly cols?: number
  readonly rows?: number
}

type WorkspaceTerminalManagerOptions = {
  readonly processFactory?: TerminalProcessFactory
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly shell?: string
  readonly now?: () => number
  readonly createId?: () => string
  readonly flushIntervalMs?: number
  readonly flushMaxChars?: number
  readonly maxScrollbackChars?: number
  readonly maxPerProject?: number
  readonly maxTotal?: number
}

type TerminalSessionRecord = {
  readonly id: string
  readonly projectId: string
  readonly cwd: string
  readonly name: string
  readonly createdAt: number
  cols: number
  rows: number
  status: TerminalSessionStatus
  exitCode: number | null
  scrollback: string
  pendingOutput: string
  flushTimer: ReturnType<typeof setTimeout> | null
  process: TerminalProcessHandle
  unsubscribeData: () => void
  unsubscribeExit: () => void
  generation: number
}

function clampDimension(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function isAbsoluteForPlatform(platform: NodeJS.Platform, candidate: string): boolean {
  return platform === 'win32' ? win32Path.isAbsolute(candidate) : posixPath.isAbsolute(candidate)
}

function validateWorkingDirectory(cwd: string, platform: NodeJS.Platform): void {
  if (cwd.length === 0 || cwd.includes('\0') || !isAbsoluteForPlatform(platform, cwd)) {
    throw new Error('Terminal working directory must be a valid absolute path.')
  }
}

function resolveCanonicalDirectory(cwd: string): string {
  let canonical: string
  try {
    canonical = realpathSync(cwd)
  } catch {
    throw new Error('Terminal working directory does not exist.')
  }
  const info = statSync(canonical)
  if (!info.isDirectory()) {
    throw new Error('Terminal working directory is not a directory.')
  }
  return canonical
}

function buildTerminalEnv(sourceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized = sanitizeExternalAppEnv(sourceEnv)
  const lang = sanitized.LANG?.trim()
  return {
    ...sanitized,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: lang && lang.length > 0 ? lang : 'en_US.UTF-8'
  }
}

function isExecutableFile(candidatePath: string): boolean {
  try {
    accessSync(candidatePath, constants.X_OK)
    return statSync(candidatePath).isFile()
  } catch {
    return false
  }
}

function resolveDefaultPosixShell(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  const configured = env.SHELL?.trim()
  if (configured && configured.length > 0 && isExecutableFile(configured)) {
    return configured
  }
  if (platform === 'darwin' && isExecutableFile('/bin/zsh')) {
    return '/bin/zsh'
  }
  if (isExecutableFile('/bin/bash')) {
    return '/bin/bash'
  }
  return '/bin/sh'
}

function resolvePosixShellArgs(shellPath: string): readonly string[] {
  const base = posixPath.basename(shellPath).toLowerCase()
  if (base === 'zsh' || base === 'bash' || base === 'fish') {
    return ['-l']
  }
  return ['-i']
}

function appendScrollback(current: string, chunk: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (chunk.length >= maxChars) {
    return chunk.slice(chunk.length - maxChars)
  }
  const combined = current + chunk
  if (combined.length <= maxChars) {
    return combined
  }
  return combined.slice(combined.length - maxChars)
}

function toSummary(record: TerminalSessionRecord): TerminalSessionSummary {
  return {
    id: record.id,
    projectId: record.projectId,
    name: record.name,
    status: record.status,
    exitCode: record.exitCode,
    createdAt: record.createdAt
  }
}

function createDefaultTerminalProcess(input: TerminalProcessSpawnInput): TerminalProcessHandle {
  const canonicalCwd = resolveCanonicalDirectory(input.cwd)
  const isWindows = input.platform === 'win32'
  const shellPath = input.shell?.trim()
  if (isWindows) {
    // Load the native addon only on the platform where we ship its prebuilt binaries.
    const pty: typeof import('node-pty') = createRequire(import.meta.url)('node-pty')
    const shell =
      shellPath ||
      win32Path.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      )
    const child = pty.spawn(shell, ['-NoLogo', '-NoProfile', '-NoExit'], {
      cwd: canonicalCwd,
      env: input.env,
      cols: input.cols,
      rows: input.rows,
      useConpty: true
    })
    return {
      write: (data) => child.write(data),
      resize: (cols, rows) => child.resize(cols, rows),
      kill: () => child.kill(),
      onData: (listener) => {
        const subscription = child.onData(listener)
        return () => subscription.dispose()
      },
      onExit: (listener) => {
        const subscription = child.onExit(({ exitCode }) => listener(exitCode))
        return () => subscription.dispose()
      }
    }
  }
  const command = 'python3'
  const posixShell =
    shellPath && shellPath.length > 0
      ? shellPath
      : resolveDefaultPosixShell(input.platform, input.env)
  const args = [
    '-u',
    '-c',
    POSIX_PTY_BRIDGE_SCRIPT,
    posixShell,
    canonicalCwd,
    String(input.cols),
    String(input.rows),
    ...resolvePosixShellArgs(posixShell)
  ]

  const child = spawn(command, args, {
    cwd: canonicalCwd,
    env: input.env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })

  const dataListeners = new Set<(chunk: string) => void>()
  const exitListeners = new Set<(exitCode: number | null) => void>()
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')

  let exited = false
  let killEscalationTimer: ReturnType<typeof setTimeout> | null = null

  const clearKillTimer = (): void => {
    if (killEscalationTimer !== null) {
      clearTimeout(killEscalationTimer)
      killEscalationTimer = null
    }
  }

  const emitData = (text: string): void => {
    if (text.length === 0) return
    for (const listener of Array.from(dataListeners)) {
      listener(text)
    }
  }

  const emitExit = (exitCode: number | null): void => {
    if (exited) return
    exited = true
    clearKillTimer()
    const trailingStdout = stdoutDecoder.end()
    const trailingStderr = stderrDecoder.end()
    if (trailingStdout.length > 0) emitData(trailingStdout)
    if (trailingStderr.length > 0) emitData(trailingStderr)
    for (const listener of Array.from(exitListeners)) {
      listener(exitCode)
    }
    dataListeners.clear()
    exitListeners.clear()
  }

  child.stdin.on('error', () => undefined)
  child.stdout.on('data', (chunk: Buffer) => {
    emitData(stdoutDecoder.write(chunk))
  })
  child.stderr.on('data', (chunk: Buffer) => {
    emitData(stderrDecoder.write(chunk))
  })
  child.once('close', (code) => {
    emitExit(code)
  })
  child.once('error', () => {
    emitExit(null)
  })

  const writeControl = (payload: string): void => {
    if (exited || child.stdin.destroyed || !child.stdin.writable) return
    try {
      child.stdin.write(payload)
    } catch {
      // Pipe closed concurrently with process exit.
    }
  }

  return {
    write: (data: string): void => {
      if (data.length === 0) return
      const encoded = Buffer.from(data, 'utf8').toString('base64')
      writeControl(`${JSON.stringify({ t: 'i', b: encoded })}\n`)
    },
    resize: (cols: number, rows: number): void => {
      writeControl(`${JSON.stringify({ t: 'r', c: cols, r: rows })}\n`)
    },
    kill: (): void => {
      if (exited) return
      try {
        if (!child.stdin.destroyed) child.stdin.end()
      } catch {
        // Ignore already-closed stdin.
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already-exited child.
      }
      if (killEscalationTimer === null) {
        killEscalationTimer = setTimeout(() => {
          killEscalationTimer = null
          if (exited) return
          try {
            child.kill('SIGKILL')
          } catch {
            // Process exited right before escalation.
          }
        }, PROCESS_KILL_ESCALATION_MS)
        killEscalationTimer.unref()
      }
    },
    onData: (listener: (chunk: string) => void): (() => void) => {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onExit: (listener: (exitCode: number | null) => void): (() => void) => {
      exitListeners.add(listener)
      return () => {
        exitListeners.delete(listener)
      }
    }
  }
}

/**
 * Manages workspace-scoped interactive PTY terminal sessions with bounded
 * scrollback replay, 16 ms / 16 KiB output batching, and deterministic teardown.
 */
class WorkspaceTerminalManager {
  private readonly sessions = new Map<string, TerminalSessionRecord>()
  private readonly listeners = new Set<TerminalEventListener>()
  private readonly processFactory: TerminalProcessFactory
  private readonly platform: NodeJS.Platform
  private readonly sourceEnv: NodeJS.ProcessEnv
  private readonly shell: string | undefined
  private readonly now: () => number
  private readonly createId: () => string
  private readonly flushIntervalMs: number
  private readonly flushMaxChars: number
  private readonly maxScrollbackChars: number
  private readonly maxPerProject: number
  private readonly maxTotal: number
  private disposed = false

  constructor(options: WorkspaceTerminalManagerOptions = {}) {
    this.processFactory = options.processFactory ?? createDefaultTerminalProcess
    this.platform = options.platform ?? process.platform
    this.sourceEnv = options.env ?? process.env
    this.shell = options.shell
    this.now = options.now ?? Date.now
    this.createId = options.createId ?? randomUUID
    this.flushIntervalMs = options.flushIntervalMs ?? OUTPUT_FLUSH_INTERVAL_MS
    this.flushMaxChars = options.flushMaxChars ?? OUTPUT_FLUSH_MAX_CHARS
    this.maxScrollbackChars = options.maxScrollbackChars ?? TERMINAL_SCROLLBACK_MAX_CHARS
    this.maxPerProject = options.maxPerProject ?? MAX_TERMINALS_PER_PROJECT
    this.maxTotal = options.maxTotal ?? MAX_TOTAL_TERMINALS
  }

  list(projectId: string): readonly TerminalSessionSummary[] {
    const summaries: TerminalSessionSummary[] = []
    for (const record of this.sessions.values()) {
      if (record.projectId === projectId) {
        summaries.push(toSummary(record))
      }
    }
    return summaries
  }

  create(input: CreateTerminalSessionInput): TerminalAttachResponse {
    this.assertActive()
    validateWorkingDirectory(input.cwd, this.platform)

    let projectCount = 0
    for (const existing of this.sessions.values()) {
      if (existing.projectId === input.projectId) {
        projectCount += 1
      }
    }
    if (projectCount >= this.maxPerProject) {
      throw new Error(`Maximum of ${this.maxPerProject} terminals reached for this workspace.`)
    }
    if (this.sessions.size >= this.maxTotal) {
      throw new Error(`Maximum of ${this.maxTotal} active terminals reached.`)
    }

    const id = this.createId()
    const cols = clampDimension(
      input.cols,
      DEFAULT_TERMINAL_COLS,
      MIN_TERMINAL_COLS,
      MAX_TERMINAL_COLS
    )
    const rows = clampDimension(
      input.rows,
      DEFAULT_TERMINAL_ROWS,
      MIN_TERMINAL_ROWS,
      MAX_TERMINAL_ROWS
    )
    const trimmedName = input.name?.trim()
    const name =
      trimmedName && trimmedName.length > 0 ? trimmedName : this.nextAutoName(input.projectId)

    const proc = this.spawnProcess(input.cwd, cols, rows)
    const record: TerminalSessionRecord = {
      id,
      projectId: input.projectId,
      cwd: input.cwd,
      name,
      createdAt: this.now(),
      cols,
      rows,
      status: 'connected',
      exitCode: null,
      scrollback: '',
      pendingOutput: '',
      flushTimer: null,
      process: proc,
      unsubscribeData: () => undefined,
      unsubscribeExit: () => undefined,
      generation: 1
    }

    this.sessions.set(id, record)
    this.bindProcess(record, proc, record.generation)

    return {
      session: toSummary(record),
      scrollback: record.scrollback
    }
  }

  attach(sessionId: string): TerminalAttachResponse {
    const record = this.requireSession(sessionId)
    this.flushPendingOutput(record)
    return {
      session: toSummary(record),
      scrollback: record.scrollback
    }
  }

  write(sessionId: string, data: string): void {
    const record = this.requireSession(sessionId)
    if (record.status !== 'connected' || data.length === 0) return
    record.process.write(data)
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const record = this.requireSession(sessionId)
    const clampedCols = clampDimension(cols, record.cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)
    const clampedRows = clampDimension(rows, record.rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS)
    record.cols = clampedCols
    record.rows = clampedRows
    if (record.status === 'connected') {
      record.process.resize(clampedCols, clampedRows)
    }
  }

  kill(sessionId: string): void {
    const record = this.sessions.get(sessionId)
    if (!record) return
    this.sessions.delete(sessionId)
    this.teardownRecordProcess(record)
  }

  restart(sessionId: string): TerminalAttachResponse {
    this.assertActive()
    const record = this.requireSession(sessionId)
    validateWorkingDirectory(record.cwd, this.platform)

    this.teardownRecordProcess(record)
    record.scrollback = ''
    record.status = 'exited'
    record.exitCode = null

    const nextGeneration = record.generation
    const nextProcess = this.spawnProcess(record.cwd, record.cols, record.rows)
    record.process = nextProcess
    record.status = 'connected'
    record.exitCode = null
    this.bindProcess(record, nextProcess, nextGeneration)

    return {
      session: toSummary(record),
      scrollback: ''
    }
  }

  subscribe(listener: TerminalEventListener): () => void {
    if (this.disposed) {
      return () => undefined
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const activeRecords = [...this.sessions.values()]
    this.sessions.clear()
    this.listeners.clear()
    for (const record of activeRecords) {
      try {
        this.teardownRecordProcess(record)
      } catch (error) {
        console.error('Failed to dispose workspace terminal session cleanly.', error)
      }
    }
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error('Terminal manager has been disposed.')
    }
  }

  private requireSession(sessionId: string): TerminalSessionRecord {
    const record = this.sessions.get(sessionId)
    if (!record) {
      throw new Error('Terminal session not found.')
    }
    return record
  }

  private nextAutoName(projectId: string): string {
    const existingNames = new Set<string>()
    for (const record of this.sessions.values()) {
      if (record.projectId === projectId) {
        existingNames.add(record.name)
      }
    }
    let index = 1
    while (existingNames.has(`Terminal ${index}`)) {
      index += 1
    }
    return `Terminal ${index}`
  }

  private spawnProcess(cwd: string, cols: number, rows: number): TerminalProcessHandle {
    return this.processFactory({
      cwd,
      cols,
      rows,
      env: buildTerminalEnv(this.sourceEnv),
      platform: this.platform,
      shell: this.shell
    })
  }

  private bindProcess(
    record: TerminalSessionRecord,
    proc: TerminalProcessHandle,
    generation: number
  ): void {
    record.unsubscribeData = proc.onData((chunk) => {
      if (
        this.disposed ||
        this.sessions.get(record.id) !== record ||
        record.generation !== generation
      ) {
        return
      }
      this.enqueueOutput(record, chunk)
    })

    record.unsubscribeExit = proc.onExit((exitCode) => {
      if (
        this.disposed ||
        this.sessions.get(record.id) !== record ||
        record.generation !== generation
      ) {
        return
      }
      this.flushPendingOutput(record)
      record.status = 'exited'
      record.exitCode = exitCode
      this.emit({
        type: 'exit',
        sessionId: record.id,
        exitCode
      })
    })
  }

  private teardownRecordProcess(record: TerminalSessionRecord): void {
    record.generation += 1
    if (record.flushTimer !== null) {
      clearTimeout(record.flushTimer)
      record.flushTimer = null
    }
    record.pendingOutput = ''
    record.unsubscribeData()
    record.unsubscribeExit()
    record.unsubscribeData = () => undefined
    record.unsubscribeExit = () => undefined
    record.process.kill()
  }

  private enqueueOutput(record: TerminalSessionRecord, chunk: string): void {
    if (chunk.length === 0) return
    record.scrollback = appendScrollback(record.scrollback, chunk, this.maxScrollbackChars)
    record.pendingOutput += chunk
    if (record.pendingOutput.length >= this.flushMaxChars) {
      this.flushPendingOutput(record)
      return
    }
    if (record.flushTimer === null) {
      record.flushTimer = setTimeout(() => {
        record.flushTimer = null
        this.flushPendingOutput(record)
      }, this.flushIntervalMs)
    }
  }

  private flushPendingOutput(record: TerminalSessionRecord): void {
    if (record.flushTimer !== null) {
      clearTimeout(record.flushTimer)
      record.flushTimer = null
    }
    if (record.pendingOutput.length === 0) return
    const data = record.pendingOutput
    record.pendingOutput = ''
    this.emit({
      type: 'data',
      sessionId: record.id,
      data
    })
  }

  private emit(event: TerminalEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event)
      } catch (error) {
        console.error('Terminal event listener threw an error.', error)
      }
    }
  }
}

export type {
  CreateTerminalSessionInput,
  TerminalEventListener,
  TerminalProcessFactory,
  TerminalProcessHandle,
  TerminalProcessSpawnInput,
  WorkspaceTerminalManagerOptions
}
export {
  buildTerminalEnv,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  MAX_TERMINALS_PER_PROJECT,
  MAX_TOTAL_TERMINALS,
  OUTPUT_FLUSH_INTERVAL_MS,
  OUTPUT_FLUSH_MAX_CHARS,
  WorkspaceTerminalManager
}
