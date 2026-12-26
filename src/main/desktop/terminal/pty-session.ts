import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { win32 as win32Path } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { POSIX_PTY_BRIDGE_SCRIPT } from './posix-pty-bridge'
import {
  resolveCanonicalDirectory,
  resolveDefaultPosixShell,
  resolvePosixShellArgs
} from './shell-env'
import {
  PROCESS_KILL_ESCALATION_MS,
  type TerminalProcessHandle,
  type TerminalProcessSpawnInput
} from './types'

function spawnWindowsTerminalProcess(
  input: TerminalProcessSpawnInput,
  canonicalCwd: string,
  shellPath: string | undefined
): TerminalProcessHandle {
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

function createDefaultTerminalProcess(input: TerminalProcessSpawnInput): TerminalProcessHandle {
  const canonicalCwd = resolveCanonicalDirectory(input.cwd)
  const shellPath = input.shell?.trim()
  if (input.platform === 'win32') {
    return spawnWindowsTerminalProcess(input, canonicalCwd, shellPath)
  }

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

  const child = spawn('python3', args, {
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

export { createDefaultTerminalProcess }
