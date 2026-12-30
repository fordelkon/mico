import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { utf8CmdArgs } from './cmd'
import type {
  ActiveBashSandbox,
  BashExecResult,
  BashOperations,
  GitWriteScope,
  LocalBashProcessSpawner,
  ShellConfig
} from './types'

const SIGTERM_GRACE_MS = 500
const FORCE_KILL_DEADLINE_MS = 5_000
const DEFAULT_BASIC_POST_EXIT_PIPE_IDLE_MS = 100

const SANDBOX_RUNNER_FAILURE_RE = /\b(?:sandbox-exec|bwrap):\s|\bsandbox_init\b/i
const SANDBOX_DENIAL_RE =
  /\b(?:Operation not permitted|Read-only file system|EPERM|Permission denied)\b/i

const SENSITIVE_ENV_NAME_RE = /KEY|PASSWORD|SECRET|TOKEN|AUTH|CREDENTIAL|COOKIE|PRIVATE/i
const CLOUD_OR_CI_ENV_PREFIX_RE = /^(?:AWS|AZURE|GCP|GITHUB|GH)_/i
const DYLD_ENV_PREFIX_RE = /^DYLD_/i
const SCRUBBED_EXACT_ENV_NAMES = new Set([
  'GOOGLE_APPLICATION_CREDENTIALS',
  'NPM_TOKEN',
  'ELECTRON_RUN_AS_NODE',
  'BASH_ENV',
  'ENV',
  'LD_PRELOAD'
])
const MAX_CACHED_ENV_KEYS = 512
const scrubbedEnvKeyDecisionCache = new Map<string, boolean>()

function isScrubbedEnvKey(key: string): boolean {
  const cached = scrubbedEnvKeyDecisionCache.get(key)
  if (cached !== undefined) return cached
  const scrubbed =
    SENSITIVE_ENV_NAME_RE.test(key) ||
    CLOUD_OR_CI_ENV_PREFIX_RE.test(key) ||
    DYLD_ENV_PREFIX_RE.test(key) ||
    SCRUBBED_EXACT_ENV_NAMES.has(key.toUpperCase())
  if (scrubbedEnvKeyDecisionCache.size >= MAX_CACHED_ENV_KEYS) {
    const oldest = scrubbedEnvKeyDecisionCache.keys().next()
    if (!oldest.done) scrubbedEnvKeyDecisionCache.delete(oldest.value)
  }
  scrubbedEnvKeyDecisionCache.set(key, scrubbed)
  return scrubbed
}

/**
 * Strips credentials, tokens, cloud/CI environment variables, dynamic-linker preloads,
 * ambient non-interactive shell startup hooks, and Electron runtime overrides before
 * spawning child processes, while injecting clean non-interactive defaults.
 */
function scrubbedParentEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined || isScrubbedEnvKey(key)) continue
    sanitized[key] = value
  }
  sanitized.NO_COLOR = '1'
  sanitized.TERM = 'dumb'
  sanitized.PAGER = 'cat'
  sanitized.GIT_PAGER = 'cat'
  return sanitized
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

function formatSandboxLabel(sandbox: Exclude<ActiveBashSandbox, 'none'>): string {
  if (sandbox === 'mxc') return 'Windows MXC'
  return sandbox === 'seatbelt' ? 'macOS Seatbelt' : 'Linux bubblewrap (bwrap)'
}

type WaitForChildProcessOptions = {
  child: ChildProcess
  timeoutMs: number
  signal: AbortSignal
  postExitPipeIdleMs: number
  activeSandbox: ActiveBashSandbox
  canonicalCwd: string
  gitWriteAccess?: GitWriteScope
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
  gitWriteAccess,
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
        if (gitWriteAccess === 'metadata') {
          onStderr(
            `\n[Sandbox notice: ${label} blocked a write, file access, or network operation outside the allowed scope. Allowed write scope: ${canonicalCwd} (with repository Git metadata writes permitted, while .git/hooks, .git/config, other protected paths such as .husky, .npmrc, .env*, host credentials, and network rules remain enforced) and temporary directories (/tmp). Adjust the command to stay within the allowed scope instead of retrying blocked operations.]\n`
          )
        } else if (gitWriteAccess === 'config') {
          onStderr(
            `\n[Sandbox notice: ${label} blocked a write, file access, or network operation outside the allowed scope. Allowed write scope: ${canonicalCwd} (with repository Git metadata and config writes permitted, while .git/hooks, other protected paths such as .husky, .npmrc, .env*, host credentials, and network rules remain enforced) and temporary directories (/tmp). Adjust the command to stay within the allowed scope instead of retrying blocked operations.]\n`
          )
        } else {
          onStderr(
            `\n[Sandbox notice: ${label} blocked a write, file access, or network operation outside the allowed scope. Allowed write scope: ${canonicalCwd} (excluding protected repository/config paths such as .git, .husky, .npmrc, .env*) and temporary directories (/tmp); standalone Git write commands require approval in workspace-write mode. Adjust the command to stay within the allowed scope instead of retrying blocked writes.]\n`
          )
        }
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

type BasicBashOperationsOptions = {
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

function resolveBasicShellConfig(): ShellConfig & { cmd?: boolean } {
  if (process.platform !== 'win32') {
    return { executable: process.env.SHELL ?? '/bin/sh', arguments: ['-c'] }
  }

  const gitBashPaths = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter((directory): directory is string => Boolean(directory))
    .map((directory) => join(directory, 'Git', 'bin', 'bash.exe'))
  const gitBash = gitBashPaths.find(existsSync)
  if (gitBash) return { executable: gitBash, arguments: ['-c'] }

  return { executable: process.env.ComSpec ?? 'cmd.exe', arguments: utf8CmdArgs(), cmd: true }
}

/**
 * Plain unsandboxed shell runner backed only by Node child-process primitives
 * (zero OS-sandbox, egress-proxy, or governance dependencies). Used by the minimal
 * kernel when no host sandbox backend is injected.
 */
function createBasicBashOperations(options: BasicBashOperationsOptions = {}): BashOperations {
  const spawnFn = options.spawnProcess ?? spawn
  const postExitPipeIdleMs = options.postExitPipeIdleMs ?? DEFAULT_BASIC_POST_EXIT_PIPE_IDLE_MS

  return {
    async exec(command, cwd, { timeoutMs, signal, onStdout, onStderr }) {
      if (signal.aborted) throw new Error('Command aborted')
      const shell = resolveBasicShellConfig()
      const env: NodeJS.ProcessEnv = options.inheritEnv ? { ...process.env } : scrubbedParentEnv()
      const spawnExecutable = shell.executable
      const spawnArgs = shell.cmd ? shell.arguments : [...shell.arguments, command]
      if (shell.cmd) {
        env.ComSpec = shell.executable
        env.MICO_CMD = command
      }

      const child: ChildProcess = spawnFn(spawnExecutable, spawnArgs, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        windowsVerbatimArguments: shell.cmd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })

      return await waitForChildProcess({
        child,
        timeoutMs,
        signal,
        postExitPipeIdleMs,
        activeSandbox: 'none',
        canonicalCwd: cwd,
        onStdout,
        onStderr
      })
    }
  }
}

export {
  createBasicBashOperations,
  scrubbedParentEnv,
  waitForChildProcess,
  type BasicBashOperationsOptions
}
