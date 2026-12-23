import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { LINUX_BWRAP_EXEC, buildBwrapArgs, isBwrapAvailable } from './bwrap'
import { scrubbedParentEnv, waitForChildProcess } from './process'
import { canonicalizePath } from './sandbox'
import { MACOS_SANDBOX_EXEC, buildSeatbeltProfile, isSeatbeltAvailable } from './seatbelt'
import type {
  ActiveBashSandbox,
  BashOperations,
  LocalBashOperationsOptions,
  LocalBashSandboxMode,
  ShellConfig
} from './types'

const DEFAULT_POST_EXIT_PIPE_IDLE_MS = 100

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

function resolveActiveBashSandbox(
  mode: LocalBashSandboxMode,
  hasCustomSpawner = false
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

function createLocalBashOperations(options: LocalBashOperationsOptions = {}): BashOperations {
  const spawnFn = options.spawnProcess ?? spawn
  const requestedSandbox: LocalBashSandboxMode = options.sandbox ?? 'none'
  const activeSandbox = resolveActiveBashSandbox(
    requestedSandbox,
    options.spawnProcess !== undefined
  )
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
          buildSeatbeltProfile(cwd, {
            deniedReadPaths: options.deniedReadPaths,
            denyNetwork: options.denyNetwork
          }),
          shell.executable,
          ...shell.arguments,
          command
        ]
      } else if (activeSandbox === 'bwrap') {
        spawnExecutable = LINUX_BWRAP_EXEC
        spawnArgs = buildBwrapArgs(cwd, shell, command, options.deniedReadPaths, {
          denyNetwork: options.denyNetwork
        })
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

export { createLocalBashOperations, resolveActiveBashSandbox }
