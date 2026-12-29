import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { SandboxMode, SandboxNetworkPolicy } from '@mico/protocol'

import type { EgressProxyDecision } from '../../governance/sandbox/egress-proxy'
import type { ActiveBashSandbox, GitWriteScope } from '../../ports/tool-contract'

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
  /**
   * Scoped `.git` write grant passed only by the authorization layer for verified
   * pure-Git commands in `workspace-write` mode. Ignored in `read-only` mode and
   * stripped in isolated subagent worktrees.
   */
  gitWriteAccess?: GitWriteScope
}

type BashExecResult = {
  exitCode: number | null
  timedOut: boolean
}

type BashOperations = {
  readonly shell?: 'cmd'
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

type LocalBashSandboxMode = ActiveBashSandbox | 'auto'

type EgressProxyEndpoint = {
  httpPort?: number
  socksPort?: number
  unixSocketPath?: string
}

type EgressProxyChildEnv = {
  HTTP_PROXY?: string
  HTTPS_PROXY?: string
  ALL_PROXY?: string
  http_proxy?: string
  https_proxy?: string
  all_proxy?: string
  NO_PROXY?: string
  no_proxy?: string
  MICO_EGRESS_PROXY_SOCKET?: string
}

type SeatbeltProfileOptions = {
  /** Additional files or directories that the sandboxed process must not read. */
  deniedReadPaths?: readonly string[]
  /** Legacy boolean toggle: when true (and `networkPolicy` is omitted), denies all network access. */
  denyNetwork?: boolean
  /** Filesystem containment tier (`'read-only'` or `'workspace-write'`). Defaults to `'workspace-write'`. */
  sandboxMode?: SandboxMode
  /** Network isolation policy (`'deny'`, `'allowlist-proxy'`, or `'unrestricted'`). */
  networkPolicy?: SandboxNetworkPolicy
  /** Host egress proxy endpoints used when `networkPolicy === 'allowlist-proxy'`. */
  egressProxy?: EgressProxyEndpoint
  /** Scoped `.git` write grant authorized for a verified pure-Git command in `workspace-write` mode. */
  gitWriteAccess?: GitWriteScope
}

type BwrapArgsOptions = {
  /** Legacy boolean toggle: when true (and `networkPolicy` is omitted), isolates network (`--unshare-net`). */
  denyNetwork?: boolean
  /** Filesystem containment tier (`'read-only'` or `'workspace-write'`). Defaults to `'workspace-write'`. */
  sandboxMode?: SandboxMode
  /** Network isolation policy (`'deny'`, `'allowlist-proxy'`, or `'unrestricted'`). */
  networkPolicy?: SandboxNetworkPolicy
  /** Host egress proxy endpoints used when `networkPolicy === 'allowlist-proxy'`. */
  egressProxy?: EgressProxyEndpoint
  /** Scoped `.git` write grant authorized for a verified pure-Git command in `workspace-write` mode. */
  gitWriteAccess?: GitWriteScope
}

type LocalBashProcessSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

type LocalBashSandboxOptions = {
  /**
   * Optional OS-level write containment backend:
   * - `'seatbelt'`: macOS `/usr/bin/sandbox-exec`
   * - `'bwrap'`: Linux bubblewrap (`bwrap`)
   * - 'mxc': Windows ProcessContainer with offline networking and mandatory containment
   * - 'auto': detect a supported native sandbox
   * - `'none'`: no OS sandbox wrapper (default)
   */
  sandbox?: LocalBashSandboxMode
  /** User-selected installation roots to check before automatic MXC discovery. */
  mxcToolRoots?: readonly string[]
  /** Prefer these bin directories only when discovered on this Mac. */
  macToolBins?: readonly string[]
  /** Allow read-only access to a regular workspace-root .git directory in MXC. */
  mxcReadGitMetadata?: boolean
  /**
   * Filesystem containment tier:
   * - `'read-only'`: kernel blocks writes to the workspace (only `/dev/*` and temp dirs writable)
   * - `'workspace-write'`: workspace writable except Tier-0 protected control/credential paths (default)
   * - `'full-access'`: explicitly bypasses OS sandbox wrapping
   */
  sandboxMode?: SandboxMode
  /**
   * Network isolation policy inside active OS sandboxes:
   * - `'deny'`: blocks all network access (`(deny network*)` / `--unshare-net`)
   * - `'allowlist-proxy'`: blocks direct network access and routes via host egress proxy
   * - `'unrestricted'`: leaves network unrestricted (default when `denyNetwork` is not set)
   */
  networkPolicy?: SandboxNetworkPolicy
  /** Allowed domains when `networkPolicy === 'allowlist-proxy'`. */
  allowlistDomains?: readonly string[]
  /** Pre-started host egress proxy endpoints to wire into the OS sandbox and child env. */
  egressProxy?: EgressProxyEndpoint
  /** Optional audit callback invoked for ephemeral egress proxy allow/deny decisions. */
  onEgressDecision?: (decision: EgressProxyDecision) => void
  /**
   * When true and a sandbox was requested (`'seatbelt'`, `'bwrap'`, or `'auto'`) but no
   * runner is available, fail with an actionable error instead of running unsandboxed.
   */
  failClosed?: boolean
  /** Files or directories denied for reading inside OS sandboxes (e.g., `providers.db`, `~/.ssh`). */
  deniedReadPaths?: readonly string[]
  /**
   * When true (and `networkPolicy` is omitted), deny network access inside active OS sandboxes
   * (`(deny network*)` for macOS Seatbelt, `--unshare-net` for Linux bubblewrap). Defaults to false.
   */
  denyNetwork?: boolean
  /** Whether execution runs inside an isolated git worktree. */
  inWorktree?: boolean
}

type LocalBashOperationsOptions = LocalBashSandboxOptions & {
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
  type ActiveBashSandbox,
  type BashExecOptions,
  type BashExecResult,
  type BashOperations,
  type BwrapArgsOptions,
  type EditOperations,
  type EgressProxyChildEnv,
  type EgressProxyEndpoint,
  type GitWriteScope,
  type LocalBashOperationsOptions,
  type LocalBashSandboxMode,
  type LocalBashSandboxOptions,
  type ReadOperations,
  type ReadWindowResult,
  type SearchOperations,
  type SeatbeltProfileOptions,
  type ShellConfig,
  type WorkspaceOperations,
  type WriteOperations
}
