import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions
} from 'node:child_process'
import { once } from 'node:events'
import { constants, existsSync, realpathSync, statSync } from 'node:fs'
import { access, mkdir, open, readFile, stat, writeFile, type FileHandle } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { rgPath } from '@vscode/ripgrep'

import { MAX_READ_BYTES } from './contract'

const MAX_SEARCH_OUTPUT_BYTES = 1024 * 1024
const SEARCH_TIMEOUT_MS = 30_000
const SIGTERM_GRACE_MS = 500
const FORCE_KILL_DEADLINE_MS = 5_000
const DEFAULT_POST_EXIT_PIPE_IDLE_MS = 100

const SENSITIVE_ENV_NAME_RE = /KEY|PASSWORD|SECRET|TOKEN|AUTH|CREDENTIAL|COOKIE|PRIVATE/i
const CLOUD_OR_CI_ENV_PREFIX_RE = /^(?:AWS|AZURE|GCP|GITHUB|GH)_/i
const SCRUBBED_EXACT_ENV_NAMES = new Set([
  'GOOGLE_APPLICATION_CREDENTIALS',
  'NPM_TOKEN',
  'ELECTRON_RUN_AS_NODE'
])

/**
 * Strips credentials, tokens, cloud/CI environment variables, and Electron runtime overrides
 * before spawning child processes, while injecting clean non-interactive defaults.
 */
function scrubbedParentEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (
      SENSITIVE_ENV_NAME_RE.test(key) ||
      CLOUD_OR_CI_ENV_PREFIX_RE.test(key) ||
      SCRUBBED_EXACT_ENV_NAMES.has(key.toUpperCase())
    ) {
      continue
    }
    sanitized[key] = value
  }
  sanitized.NO_COLOR = '1'
  sanitized.TERM = 'dumb'
  sanitized.PAGER = 'cat'
  sanitized.GIT_PAGER = 'cat'
  return sanitized
}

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
 * shell in non-login mode (`-c`) so shell startup profiles cannot re-export scrubbed secrets.
 */
function getShellConfig(): ShellConfig {
  if (process.platform !== 'win32')
    return { executable: process.env.SHELL ?? '/bin/sh', arguments: ['-c'] }

  const gitBashPaths = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter((directory): directory is string => Boolean(directory))
    .map((directory) => join(directory, 'Git', 'bin', 'bash.exe'))
  const gitBash = gitBashPaths.find(existsSync)
  if (gitBash) return { executable: gitBash, arguments: ['-c'] }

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

type LocalBashSandboxMode = 'none' | 'seatbelt' | 'bwrap' | 'auto'
type ActiveBashSandbox = 'none' | 'seatbelt' | 'bwrap'

type SeatbeltProfileOptions = {
  /** Additional files or directories that the sandboxed process must not read. */
  deniedReadPaths?: readonly string[]
}

type LocalBashProcessSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

type LocalBashOperationsOptions = {
  /**
   * Optional OS-level write containment:
   * - `'seatbelt'`: macOS `/usr/bin/sandbox-exec`
   * - `'bwrap'`: Linux bubblewrap (`bwrap`)
   * - `'auto'`: `'seatbelt'` on macOS, `'bwrap'` on Linux when available, `'none'` otherwise
   * - `'none'`: no OS sandbox wrapper (default)
   */
  sandbox?: LocalBashSandboxMode
  /**
   * When true and a sandbox was requested (`'seatbelt'`, `'bwrap'`, or `'auto'`) but no
   * runner is available, fail with an actionable error instead of running unsandboxed.
   */
  failClosed?: boolean
  /** Files or directories denied for reading inside OS sandboxes (e.g., `providers.db`, `~/.ssh`). */
  deniedReadPaths?: readonly string[]
  /**
   * When true, inherit the full parent `process.env` instead of scrubbing sensitive
   * tokens, cloud/CI credentials, and Electron overrides. Defaults to false.
   */
  inheritEnv?: boolean
  /**
   * Idle grace window (ms) after shell `exit` before finalizing open stdout/stderr pipes
   * inherited by background descendants. Resets on every output chunk. Defaults to 100ms.
   */
  postExitPipeIdleMs?: number
  /** Optional process spawner override for deterministic testing. */
  spawnProcess?: LocalBashProcessSpawner
}

const MACOS_SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const LINUX_BWRAP_EXEC = 'bwrap'
const SANDBOX_RUNNER_FAILURE_RE = /\b(?:sandbox-exec|bwrap):\s|\bsandbox_init\b/i
const SANDBOX_DENIAL_RE =
  /\b(?:Operation not permitted|Read-only file system|EPERM|Permission denied)\b/i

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
  '.gemini',
  '.devcontainer',
  '.idea',
  '.direnv'
] as const
const SEATBELT_PROTECTED_FILES = [
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.gitmodules',
  '.gitattributes',
  '.gitconfig',
  '.env',
  '.envrc',
  'AGENTS.md',
  'AGENTS.override.md',
  'CLAUDE.md',
  '.pre-commit-config.yaml'
] as const

let cachedSeatbeltAvailable: boolean | undefined
let cachedBwrapAvailable: boolean | undefined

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

/**
 * Checks whether Linux bubblewrap (`bwrap`) can create a minimal read-only root sandbox.
 * Returns false on non-Linux platforms or when user namespaces / bwrap are unavailable.
 */
function isBwrapAvailable(): boolean {
  if (process.platform !== 'linux') return false
  if (cachedBwrapAvailable !== undefined) return cachedBwrapAvailable
  try {
    const probe = spawnSync(
      LINUX_BWRAP_EXEC,
      [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--unshare-pid',
        '--proc',
        '/proc',
        '--die-with-parent',
        '--',
        'true'
      ],
      { stdio: 'ignore', timeout: 2_000 }
    )
    cachedBwrapAvailable = probe.status === 0
  } catch {
    cachedBwrapAvailable = false
  }
  return cachedBwrapAvailable
}

function canonicalizePath(targetPath: string): string {
  const expanded =
    targetPath === '~'
      ? homedir()
      : targetPath.startsWith('~/') || targetPath.startsWith('~\\')
        ? join(homedir(), targetPath.slice(2))
        : targetPath
  const resolved = resolve(expanded)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function escapeSbplString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

function escapePosixRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function resolveDeniedReadTargets(deniedReadPaths: readonly string[] | undefined): string[] {
  if (!deniedReadPaths?.length) return []
  const targets = new Set<string>()
  for (const rawPath of deniedReadPaths) {
    const trimmed = rawPath.trim()
    if (!trimmed) continue
    const expanded =
      trimmed === '~'
        ? homedir()
        : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
          ? join(homedir(), trimmed.slice(2))
          : trimmed
    const lexical = resolve(expanded)
    targets.add(lexical)
    try {
      targets.add(realpathSync.native(lexical))
    } catch {
      // Keep lexical path even when the target does not exist yet.
    }
  }
  return [...targets]
}

function buildSeatbeltProfile(cwd: string, options: SeatbeltProfileOptions = {}): string {
  const canonicalCwd = canonicalizePath(cwd)
  const escapedCwd = escapeSbplString(canonicalCwd)
  const regexCwd = escapeSbplString(escapePosixRegex(canonicalCwd))

  const writableTempRoots = new Set<string>([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    canonicalizePath(tmpdir())
  ])
  const allowTempLines = [...writableTempRoots].map(
    (dir) => `  (subpath "${escapeSbplString(dir)}")`
  )

  const denySubpaths = SEATBELT_PROTECTED_SUBPATHS.map(
    (sub) => `  (subpath "${escapedCwd}/${sub}")`
  ).join('\n')
  const denyLiterals = SEATBELT_PROTECTED_FILES.map(
    (file) => `  (literal "${escapedCwd}/${file}")`
  ).join('\n')

  const protectedDirAlternation = SEATBELT_PROTECTED_SUBPATHS.map((sub) =>
    escapeSbplString(escapePosixRegex(sub))
  ).join('|')
  const protectedFileAlternation = [
    ...SEATBELT_PROTECTED_FILES.map((file) => escapeSbplString(escapePosixRegex(file))),
    '\\\\.env\\\\.[^/]+',
    '\\\\.yarnrc\\\\.[^/]+',
    '\\\\.cargo/config\\\\.toml'
  ].join('|')

  const sections = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    `  (subpath "${escapedCwd}")`,
    ...allowTempLines,
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/ptmx")',
    ')',
    '(deny file-write*',
    denySubpaths,
    denyLiterals,
    `  (regex "^${regexCwd}/(.*/)?(${protectedDirAlternation})(/.*)?$")`,
    `  (regex "^${regexCwd}/(.*/)?(${protectedFileAlternation})$")`,
    ')'
  ]

  const deniedReadTargets = resolveDeniedReadTargets(options.deniedReadPaths)
  if (deniedReadTargets.length > 0) {
    const denyReadRules = deniedReadTargets
      .flatMap((target) => {
        const escaped = escapeSbplString(target)
        return [`  (literal "${escaped}")`, `  (subpath "${escaped}")`]
      })
      .join('\n')
    sections.push('(deny file-read*', denyReadRules, ')')
  }

  return sections.join('\n')
}

function buildBwrapArgs(
  cwd: string,
  shell: ShellConfig,
  command: string,
  deniedReadPaths?: readonly string[]
): string[] {
  const canonicalCwd = canonicalizePath(cwd)
  const args = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--unshare-pid',
    '--proc',
    '/proc',
    '--die-with-parent',
    '--tmpfs',
    '/tmp',
    '--bind',
    canonicalCwd,
    canonicalCwd
  ]

  for (const relativeProtected of [...SEATBELT_PROTECTED_SUBPATHS, ...SEATBELT_PROTECTED_FILES]) {
    const protectedPath = join(canonicalCwd, relativeProtected)
    if (existsSync(protectedPath)) {
      args.push('--ro-bind', protectedPath, protectedPath)
    }
  }

  for (const deniedTarget of resolveDeniedReadTargets(deniedReadPaths)) {
    try {
      const info = statSync(deniedTarget)
      if (info.isDirectory()) {
        args.push('--tmpfs', deniedTarget)
      } else if (info.isFile()) {
        args.push('--ro-bind', '/dev/null', deniedTarget)
      }
    } catch {
      // Target does not exist; nothing to mask inside the mount namespace.
    }
  }

  args.push('--', shell.executable, ...shell.arguments, command)
  return args
}

function resolveActiveSandbox(
  mode: LocalBashSandboxMode,
  hasCustomSpawner: boolean
): ActiveBashSandbox {
  if (mode === 'none') return 'none'
  if (mode === 'seatbelt') {
    return hasCustomSpawner || isSeatbeltAvailable() ? 'seatbelt' : 'none'
  }
  if (mode === 'bwrap') {
    return hasCustomSpawner || isBwrapAvailable() ? 'bwrap' : 'none'
  }
  if (process.platform === 'darwin') {
    return hasCustomSpawner || isSeatbeltAvailable() ? 'seatbelt' : 'none'
  }
  if (process.platform === 'linux') {
    return hasCustomSpawner || isBwrapAvailable() ? 'bwrap' : 'none'
  }
  return 'none'
}

function sandboxUnavailableErrorMessage(mode: LocalBashSandboxMode): string {
  if (mode === 'seatbelt') {
    return 'OS sandbox "seatbelt" was requested with failClosed enabled, but /usr/bin/sandbox-exec is unavailable on this platform or environment. Disable failClosed or run on macOS outside nested sandboxes.'
  }
  if (mode === 'bwrap') {
    return 'OS sandbox "bwrap" was requested with failClosed enabled, but bubblewrap (bwrap) is unavailable on this platform or environment. Install bubblewrap or disable failClosed.'
  }
  return 'OS sandbox "auto" was requested with failClosed enabled, but neither macOS Seatbelt nor Linux bubblewrap (bwrap) is available in this environment.'
}

function formatSandboxLabel(sandbox: Exclude<ActiveBashSandbox, 'none'>): string {
  return sandbox === 'seatbelt' ? 'macOS Seatbelt' : 'Linux bubblewrap (bwrap)'
}

type WaitForChildProcessOptions = {
  child: ChildProcess
  timeoutMs: number
  signal: AbortSignal
  postExitPipeIdleMs: number
  activeSandbox: ActiveBashSandbox
  canonicalCwd: string
  onStdout: (text: string) => void
  onStderr: (text: string) => void
}

/**
 * Waits for a spawned shell process with Pi-style post-exit pipe idle grace:
 * after `exit`, still-flushing stdout/stderr chunks reset a short idle timer so
 * output is never truncated, while silent inherited descriptors from backgrounded
 * descendants do not hang the command until timeout.
 */
function waitForChildProcess({
  child,
  timeoutMs,
  signal,
  postExitPipeIdleMs,
  activeSandbox,
  canonicalCwd,
  onStdout,
  onStderr
}: WaitForChildProcessOptions): Promise<BashExecResult> {
  return new Promise((resolvePromise, reject) => {
    let sawSandboxRunnerFailure = false
    let sawSandboxDenial = false
    let aborted = false
    let timedOut = false
    let settled = false
    let shellExited = false
    let shellExitCode: number | null = null
    let stdoutEnded = false
    let stderrEnded = false
    let stdoutFlushed = false
    let stderrFlushed = false
    let postExitIdleTimer: ReturnType<typeof setTimeout> | undefined
    let termination: Promise<void> | undefined

    const terminate = () => (termination ??= terminateProcessTree(child))
    const stdoutPipe = child.stdout
    const stderrPipe = child.stderr
    if (!stdoutPipe || !stderrPipe) {
      return reject(new Error('Failed to open child process stdio pipes'))
    }

    const stdoutDecoder = new TextDecoder()
    const stderrDecoder = new TextDecoder()

    const inspectStderr = (text: string): void => {
      if (activeSandbox === 'none') return
      if (SANDBOX_RUNNER_FAILURE_RE.test(text)) {
        sawSandboxRunnerFailure = true
      } else if (SANDBOX_DENIAL_RE.test(text)) {
        sawSandboxDenial = true
      }
    }

    const flushStdout = (): void => {
      if (stdoutFlushed || settled) return
      stdoutFlushed = true
      const text = stdoutDecoder.decode()
      if (text) onStdout(text)
    }

    const flushStderr = (): void => {
      if (stderrFlushed || settled) return
      stderrFlushed = true
      const text = stderrDecoder.decode()
      if (text) {
        inspectStderr(text)
        onStderr(text)
      }
    }

    const emitSandboxNoticeIfNeeded = (exitCode: number | null): void => {
      if (activeSandbox === 'none' || exitCode === 0) return
      const label = formatSandboxLabel(activeSandbox)
      if (sawSandboxRunnerFailure) {
        onStderr(
          `\n[Sandbox notice: ${label} runner failed to start or apply the sandbox profile. Do not retry the same command unchanged; report this sandbox environment failure.]\n`
        )
      } else if (sawSandboxDenial) {
        onStderr(
          `\n[Sandbox notice: ${label} blocked a write or file access outside the allowed scope. Allowed write scope: ${canonicalCwd} (excluding protected repository/config paths such as .git, .husky, .npmrc, .env*, AGENTS.md) and temporary directories (/tmp). Adjust the command to stay within the allowed scope instead of retrying blocked writes.]\n`
        )
      }
    }

    const finalizeNormalExit = (exitCode: number | null, destroyOpenPipes: boolean): void => {
      if (settled || aborted || timedOut) return
      flushStdout()
      flushStderr()
      emitSandboxNoticeIfNeeded(exitCode)
      settle(() => resolvePromise({ exitCode, timedOut: false }))
      if (destroyOpenPipes) {
        if (!stdoutEnded) stdoutPipe.destroy()
        if (!stderrEnded) stderrPipe.destroy()
      }
    }

    const schedulePostExitIdle = (): void => {
      if (!shellExited || settled || aborted || timedOut) return
      if (stdoutEnded && stderrEnded) {
        finalizeNormalExit(shellExitCode, false)
        return
      }
      if (postExitIdleTimer !== undefined) clearTimeout(postExitIdleTimer)
      postExitIdleTimer = setTimeout(() => {
        finalizeNormalExit(shellExitCode, true)
      }, postExitPipeIdleMs)
    }

    const stop = () => {
      if (settled || aborted || timedOut) return
      aborted = true
      if (postExitIdleTimer !== undefined) clearTimeout(postExitIdleTimer)
      void terminate().then(() => settle(() => reject(new Error('Command aborted'))))
    }

    const timeout = setTimeout(() => {
      if (settled || aborted || timedOut) return
      timedOut = true
      if (postExitIdleTimer !== undefined) clearTimeout(postExitIdleTimer)
      if (shellExited) {
        onStderr(
          `\n[Diagnostic: The shell process already exited (code ${shellExitCode ?? 'unknown'}), but a background child process kept stdout/stderr open until the command timed out.]\n`
        )
      }
      void terminate().then(() => settle(() => resolvePromise({ exitCode: null, timedOut: true })))
    }, timeoutMs)

    stdoutPipe.on('data', (chunk: Buffer) => {
      if (settled) return
      const text = stdoutDecoder.decode(chunk, { stream: true })
      if (text) onStdout(text)
      if (shellExited) schedulePostExitIdle()
    })
    stdoutPipe.once('end', () => {
      stdoutEnded = true
      flushStdout()
      if (shellExited && stderrEnded) finalizeNormalExit(shellExitCode, false)
    })

    stderrPipe.on('data', (chunk: Buffer) => {
      if (settled) return
      const text = stderrDecoder.decode(chunk, { stream: true })
      if (text) {
        inspectStderr(text)
        onStderr(text)
      }
      if (shellExited) schedulePostExitIdle()
    })
    stderrPipe.once('end', () => {
      stderrEnded = true
      flushStderr()
      if (shellExited && stdoutEnded) finalizeNormalExit(shellExitCode, false)
    })

    child.once('error', (error) => {
      const wrapped =
        activeSandbox !== 'none'
          ? new Error(`Sandbox runner (${activeSandbox}) failed to start: ${error.message}`)
          : error
      settle(() => reject(wrapped))
    })

    child.once('exit', (exitCode) => {
      if (aborted || timedOut || settled) return
      shellExited = true
      shellExitCode = exitCode
      schedulePostExitIdle()
    })

    child.once('close', (exitCode) => {
      if (aborted || timedOut || settled) return
      shellExited = true
      shellExitCode = exitCode
      finalizeNormalExit(exitCode, false)
    })

    signal.addEventListener('abort', stop, { once: true })

    /** A cancelled turn must not wait for inherited pipe handles to close. */
    function settle(action: () => void): void {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (postExitIdleTimer !== undefined) clearTimeout(postExitIdleTimer)
      signal.removeEventListener('abort', stop)
      action()
    }
  })
}

function createLocalBashOperations(options: LocalBashOperationsOptions = {}): BashOperations {
  const spawnFn = options.spawnProcess ?? spawn
  const requestedSandbox: LocalBashSandboxMode = options.sandbox ?? 'none'
  const activeSandbox = resolveActiveSandbox(requestedSandbox, options.spawnProcess !== undefined)
  const postExitPipeIdleMs = options.postExitPipeIdleMs ?? DEFAULT_POST_EXIT_PIPE_IDLE_MS

  return {
    exec(command, cwd, { timeoutMs, signal, onStdout, onStderr }) {
      if (signal.aborted) return Promise.reject(new Error('Command aborted'))
      if (requestedSandbox !== 'none' && activeSandbox === 'none' && options.failClosed) {
        return Promise.reject(new Error(sandboxUnavailableErrorMessage(requestedSandbox)))
      }

      const shell = getShellConfig()
      const canonicalCwd = canonicalizePath(cwd)
      const env = options.inheritEnv ? process.env : scrubbedParentEnv()

      let spawnExecutable = shell.executable
      let spawnArgs: string[] = [...shell.arguments, command]
      if (activeSandbox === 'seatbelt') {
        spawnExecutable = MACOS_SANDBOX_EXEC
        spawnArgs = [
          '-p',
          buildSeatbeltProfile(cwd, { deniedReadPaths: options.deniedReadPaths }),
          shell.executable,
          ...shell.arguments,
          command
        ]
      } else if (activeSandbox === 'bwrap') {
        spawnExecutable = LINUX_BWRAP_EXEC
        spawnArgs = buildBwrapArgs(cwd, shell, command, options.deniedReadPaths)
      }

      const child = spawnFn(spawnExecutable, spawnArgs, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })

      return waitForChildProcess({
        child,
        timeoutMs,
        signal,
        postExitPipeIdleMs,
        activeSandbox,
        canonicalCwd,
        onStdout,
        onStderr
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
          env: scrubbedParentEnv(),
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
  buildBwrapArgs,
  buildSeatbeltProfile,
  createLocalBashOperations,
  isBwrapAvailable,
  isSeatbeltAvailable,
  scrubbedParentEnv,
  defaultEditOperations,
  defaultReadOperations,
  defaultSearchOperations,
  defaultWriteOperations,
  type BashExecOptions,
  type BashExecResult,
  type BashOperations,
  type LocalBashOperationsOptions,
  type LocalBashSandboxMode,
  type SeatbeltProfileOptions,
  type EditOperations,
  type ReadOperations,
  type ReadWindowResult,
  type SearchOperations,
  type WorkspaceOperations,
  type WriteOperations
}
