import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { ActiveBashSandbox } from '../../ports/tool-contract'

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

type ShellConfig = { executable: string; arguments: string[] }

type LocalBashSandboxMode = 'none' | 'seatbelt' | 'bwrap' | 'auto'

type SeatbeltProfileOptions = {
  /** Additional files or directories that the sandboxed process must not read. */
  deniedReadPaths?: readonly string[]
  /** When true, deny all network operations (`(deny network*)`). Defaults to false. */
  denyNetwork?: boolean
}

type BwrapArgsOptions = {
  /** When true, isolate the network namespace (`--unshare-net`). Defaults to false. */
  denyNetwork?: boolean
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
   * When true, deny network access inside active OS sandboxes (`(deny network*)` for macOS
   * Seatbelt, `--unshare-net` for Linux bubblewrap). Defaults to false.
   */
  denyNetwork?: boolean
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

export {
  type BashExecOptions,
  type BashExecResult,
  type BashOperations,
  type BwrapArgsOptions,
  type LocalBashOperationsOptions,
  type LocalBashSandboxMode,
  type SeatbeltProfileOptions,
  type EditOperations,
  type ReadOperations,
  type ReadWindowResult,
  type SearchOperations,
  type WorkspaceOperations,
  type WriteOperations,
  type ActiveBashSandbox,
  type ShellConfig
}
