import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import {
  createEgressProxy,
  type EgressProxy,
  type EgressProxyLease,
  type TcpEgressProxy
} from '../../governance/sandbox/egress-proxy'
import {
  DEFAULT_DEV_ALLOWLIST_DOMAINS,
  workspaceBashBlockReason,
  type SandboxMode,
  type SandboxPosture
} from '../../governance/sandbox/sandbox-posture'
import {
  BWRAP_EGRESS_SOCKET_ENV_VAR,
  BWRAP_EGRESS_SOCKET_PATH,
  LINUX_BWRAP_EXEC,
  buildBwrapInvocation,
  isBwrapAvailable
} from './bwrap'
import { isMxcAvailable, runMxc } from './mxc'
import type { ActiveBashSandbox, GitWriteScope } from '../../ports/tool-contract'
import { utf8CmdArgs } from './cmd'
import { scrubbedParentEnv, waitForChildProcess } from './process'
import type {
  BashOperations,
  EgressProxyChildEnv,
  EgressProxyEndpoint,
  LocalBashOperationsOptions,
  LocalBashSandboxMode,
  ShellConfig
} from './types'
import { macToolPath } from './macos-tools'
import {
  canonicalizePath,
  isValidTcpPort,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets,
  resolveEffectiveNetworkPolicy
} from './sandbox'
import { MACOS_SANDBOX_EXEC, buildSeatbeltProfile, isSeatbeltAvailable } from './seatbelt'

type HardenedLocalBashOperationsOptions = LocalBashOperationsOptions & {
  /** Preserve a failed resolution when rebuilding local operations from a posture. */
  unavailableBackend?: SandboxPosture['unavailableBackend']
  /**
   * When true (default), active OS sandboxes block reads of standard host credential
   * paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.pypirc`,
   * `~/.config/gh`, `~/.docker/config.json`). Set to false to disable.
   */
  denyHostCredentialReads?: boolean
  /**
   * When true (default), Linux `bwrap` masks missing top-level Tier-0 protected files with
   * read-only `/dev/null` stubs and cleans up any created empty mountpoints after exit.
   */
  maskMissingProtectedFiles?: boolean
}

const DEFAULT_POST_EXIT_PIPE_IDLE_MS = 100
const REUSABLE_EGRESS_PROXY_IDLE_CLOSE_MS = 60_000

/**
 * Pi treats shell selection as an operating-system concern, not a model concern.
 * We keep the same principle in a much smaller form: prefer a real bash on Windows
 * (Git Bash is the usual installation), then fall back to cmd; Unix uses the user's
 * shell in non-login mode (`-c`) so shell startup profiles cannot re-export scrubbed secrets.
 */
function getShellConfig(): ShellConfig & { cmd?: boolean } {
  if (process.platform !== 'win32')
    return { executable: process.env.SHELL ?? '/bin/sh', arguments: ['-c'] }

  const gitBashPaths = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter((directory): directory is string => Boolean(directory))
    .map((directory) => join(directory, 'Git', 'bin', 'bash.exe'))
  const gitBash = gitBashPaths.find(existsSync)
  if (gitBash) return { executable: gitBash, arguments: ['-c'] }

  return { executable: process.env.ComSpec ?? 'cmd.exe', arguments: utf8CmdArgs(), cmd: true }
}

function resolveActiveBashSandbox(
  mode: LocalBashSandboxMode,
  hasCustomSpawner = false
): ActiveBashSandbox {
  if (mode === 'none') return 'none'
  if (mode === 'mxc' || (mode === 'auto' && process.platform === 'win32')) {
    return !hasCustomSpawner && isMxcAvailable() ? 'mxc' : 'none'
  }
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

function buildEgressProxyEnv(egressProxy?: EgressProxyEndpoint): EgressProxyChildEnv {
  if (egressProxy === undefined) return {}
  const env: EgressProxyChildEnv = {}
  if (isValidTcpPort(egressProxy.httpPort)) {
    const httpUrl = `http://127.0.0.1:${egressProxy.httpPort}`
    env.HTTP_PROXY = httpUrl
    env.HTTPS_PROXY = httpUrl
    env.ALL_PROXY = httpUrl
    env.http_proxy = httpUrl
    env.https_proxy = httpUrl
    env.all_proxy = httpUrl
  }
  if (isValidTcpPort(egressProxy.socksPort)) {
    const socksUrl = `socks5h://127.0.0.1:${egressProxy.socksPort}`
    env.ALL_PROXY = socksUrl
    env.all_proxy = socksUrl
  }
  if (egressProxy.unixSocketPath?.trim()) {
    env[BWRAP_EGRESS_SOCKET_ENV_VAR] = BWRAP_EGRESS_SOCKET_PATH
  }
  if (Object.keys(env).length > 0) {
    env.NO_PROXY = 'localhost,127.0.0.1'
    env.no_proxy = 'localhost,127.0.0.1'
  }
  return env
}

/**
 * Resolves the effective kernel containment posture for local Bash execution.
 */
function resolveSandboxPosture(options: HardenedLocalBashOperationsOptions = {}): SandboxPosture {
  const mode: SandboxMode = options.sandboxMode ?? 'workspace-write'
  const requestedSandbox: LocalBashSandboxMode = options.sandbox ?? 'none'
  const engine: ActiveBashSandbox =
    mode === 'full-access'
      ? 'none'
      : resolveActiveBashSandbox(requestedSandbox, options.spawnProcess !== undefined)
  const unavailableBackend =
    requestedSandbox === 'none' ? options.unavailableBackend : requestedSandbox
  const strictMxc = mode !== 'full-access' && (engine === 'mxc' || unavailableBackend === 'mxc')
  const networkPolicy = strictMxc
    ? 'deny'
    : mode === 'full-access'
      ? 'unrestricted'
      : resolveEffectiveNetworkPolicy(options)
  const allowlistDomains: readonly string[] = strictMxc
    ? []
    : options.allowlistDomains !== undefined
      ? [...options.allowlistDomains]
      : networkPolicy === 'allowlist-proxy'
        ? [...DEFAULT_DEV_ALLOWLIST_DOMAINS]
        : []

  const posture: SandboxPosture = {
    engine,
    mode,
    networkPolicy,
    failClosed: strictMxc || Boolean(options.failClosed),
    allowlistDomains,
    inWorktree: Boolean(options.inWorktree)
  }
  if (engine === 'none' && mode !== 'full-access' && unavailableBackend !== undefined) {
    posture.unavailableBackend = unavailableBackend
  }
  return posture
}

function createLocalBashOperations(
  options: HardenedLocalBashOperationsOptions = {}
): BashOperations {
  const spawnFn = options.spawnProcess ?? spawn
  const posture = resolveSandboxPosture(options)
  const {
    engine: activeSandbox,
    mode: sandboxMode,
    networkPolicy: effectiveNetworkPolicy
  } = posture
  const postExitPipeIdleMs = options.postExitPipeIdleMs ?? DEFAULT_POST_EXIT_PIPE_IDLE_MS

  if (activeSandbox === 'mxc') {
    return {
      shell: 'cmd',
      exec: (command, cwd, execution) =>
        runMxc(
          command,
          cwd,
          {
            readOnly: sandboxMode === 'read-only' || execution.gitInspection !== undefined,
            mxcToolRoots: options.mxcToolRoots,
            mxcReadGitMetadata: options.mxcReadGitMetadata,
            gitInspection: execution.gitInspection,
            deniedReadPaths: options.deniedReadPaths,
            gitWriteAccess:
              sandboxMode === 'read-only' ? 'none' : (execution.gitWriteAccess ?? 'none')
          },
          execution
        )
    }
  }
  let sharedTcpProxyPromise: Promise<TcpEgressProxy> | undefined
  let sharedTcpProxy: TcpEgressProxy | undefined
  let activeSharedProxyLeases = 0
  let sharedProxyIdleTimer: ReturnType<typeof setTimeout> | undefined

  const clearSharedProxyIdleTimer = (): void => {
    if (sharedProxyIdleTimer !== undefined) {
      clearTimeout(sharedProxyIdleTimer)
      sharedProxyIdleTimer = undefined
    }
  }

  const scheduleSharedProxyIdleClose = (proxy: TcpEgressProxy): void => {
    clearSharedProxyIdleTimer()
    sharedProxyIdleTimer = setTimeout(() => {
      sharedProxyIdleTimer = undefined
      if (activeSharedProxyLeases === 0 && sharedTcpProxy === proxy) {
        sharedTcpProxy = undefined
        sharedTcpProxyPromise = undefined
        void proxy.close()
      }
    }, REUSABLE_EGRESS_PROXY_IDLE_CLOSE_MS)
    sharedProxyIdleTimer.unref()
  }

  const acquireSharedSeatbeltProxy = async (): Promise<{
    readonly endpoint: EgressProxyEndpoint
    release(): Promise<void>
  }> => {
    clearSharedProxyIdleTimer()
    activeSharedProxyLeases += 1
    let proxy: TcpEgressProxy
    try {
      if (sharedTcpProxyPromise === undefined) {
        const createdPromise = createEgressProxy({
          transport: 'tcp',
          allowlistDomains: posture.allowlistDomains,
          onDecision: options.onEgressDecision
        })
        sharedTcpProxyPromise = createdPromise
        proxy = await createdPromise
        sharedTcpProxy = proxy
      } else {
        proxy = await sharedTcpProxyPromise
      }
    } catch (error) {
      activeSharedProxyLeases = Math.max(0, activeSharedProxyLeases - 1)
      if (sharedTcpProxy === undefined) {
        sharedTcpProxyPromise = undefined
      }
      throw error
    }

    proxy.updatePolicy({
      allowlistDomains: posture.allowlistDomains,
      onDecision: options.onEgressDecision
    })
    const lease: EgressProxyLease = proxy.acquireLease({
      onDecision: options.onEgressDecision
    })

    let released = false
    return {
      endpoint: { httpPort: proxy.httpPort, socksPort: proxy.socksPort },
      async release(): Promise<void> {
        if (released) return
        released = true
        await lease.release()
        activeSharedProxyLeases = Math.max(0, activeSharedProxyLeases - 1)
        if (activeSharedProxyLeases === 0 && sharedTcpProxy === proxy) {
          proxy.unref()
          scheduleSharedProxyIdleClose(proxy)
        }
      }
    }
  }

  return {
    async exec(command, cwd, { timeoutMs, signal, onStdout, onStderr, gitWriteAccess }) {
      if (signal.aborted) throw new Error('Command aborted')
      const blocked = workspaceBashBlockReason(posture)
      if (blocked) throw new Error(blocked)

      const effectiveGitWriteAccess: GitWriteScope =
        sandboxMode === 'read-only' ? 'none' : (gitWriteAccess ?? 'none')
      const shell = getShellConfig()
      const canonicalCwd = canonicalizePath(cwd)

      let ephemeralProxy: EgressProxy | undefined
      let sharedProxyHandle:
        | { readonly endpoint: EgressProxyEndpoint; release(): Promise<void> }
        | undefined
      let egressProxyBinding: EgressProxyEndpoint | undefined = options.egressProxy

      if (effectiveNetworkPolicy === 'allowlist-proxy' && egressProxyBinding === undefined) {
        if (activeSandbox === 'seatbelt') {
          sharedProxyHandle = await acquireSharedSeatbeltProxy()
          egressProxyBinding = sharedProxyHandle.endpoint
        } else if (activeSandbox === 'bwrap') {
          const proxy = await createEgressProxy({
            transport: 'unix',
            allowlistDomains: posture.allowlistDomains,
            onDecision: options.onEgressDecision
          })
          ephemeralProxy = proxy
          egressProxyBinding = { unixSocketPath: proxy.socketPath }
        }
      }

      if (signal.aborted) {
        await sharedProxyHandle?.release()
        await ephemeralProxy?.close()
        throw new Error('Command aborted')
      }

      const baseEnv: NodeJS.ProcessEnv = options.inheritEnv
        ? { ...process.env }
        : scrubbedParentEnv()
      let env: NodeJS.ProcessEnv =
        effectiveNetworkPolicy === 'allowlist-proxy' && egressProxyBinding !== undefined
          ? { ...baseEnv, ...buildEgressProxyEnv(egressProxyBinding) }
          : baseEnv

      let spawnExecutable = shell.executable
      let spawnArgs = shell.cmd ? shell.arguments : [...shell.arguments, command]
      if (shell.cmd) {
        env.ComSpec = shell.executable
        env.MICO_CMD = command
      }
      let bwrapCleanup: (() => void) | undefined

      try {
        let resolvedSandboxDeniedTargets: readonly string[] | undefined
        if (activeSandbox === 'seatbelt' || activeSandbox === 'bwrap') {
          const configuredDenied: string[] = []
          if (options.denyHostCredentialReads !== false) {
            configuredDenied.push(...resolveDefaultDeniedHostReadPaths())
          }
          if (options.deniedReadPaths?.length) {
            configuredDenied.push(...options.deniedReadPaths)
          }
          resolvedSandboxDeniedTargets = resolveDeniedReadTargets(
            configuredDenied,
            cwd,
            canonicalCwd
          )
        }

        if (process.platform === 'darwin') {
          const macDeniedTargets =
            resolvedSandboxDeniedTargets ??
            resolveDeniedReadTargets(options.deniedReadPaths, cwd, canonicalCwd)
          env.PATH = await macToolPath(
            baseEnv,
            canonicalCwd,
            options.macToolBins,
            macDeniedTargets,
            true
          )
          if (signal.aborted) throw new Error('Command aborted')
        }
        if (activeSandbox === 'seatbelt') {
          env.GIT_OPTIONAL_LOCKS = '0'
          env.GIT_TERMINAL_PROMPT = '0'
          if (effectiveGitWriteAccess === 'config' && env.GIT_TEMPLATE_DIR === undefined) {
            env.GIT_TEMPLATE_DIR = ''
          }
          spawnExecutable = MACOS_SANDBOX_EXEC
          spawnArgs = [
            '-p',
            buildSeatbeltProfile(cwd, {
              deniedReadPaths: options.deniedReadPaths,
              sandboxMode,
              networkPolicy: effectiveNetworkPolicy,
              egressProxy: egressProxyBinding,
              denyHostCredentialReads: options.denyHostCredentialReads,
              gitWriteAccess: effectiveGitWriteAccess,
              preCanonicalCwd: canonicalCwd,
              preResolvedDeniedReadTargets: resolvedSandboxDeniedTargets
            }),
            shell.executable,
            ...shell.arguments,
            command
          ]
        } else if (activeSandbox === 'bwrap') {
          env.GIT_OPTIONAL_LOCKS = '0'
          env.GIT_TERMINAL_PROMPT = '0'
          if (effectiveGitWriteAccess === 'config' && env.GIT_TEMPLATE_DIR === undefined) {
            env.GIT_TEMPLATE_DIR = ''
          }
          spawnExecutable = LINUX_BWRAP_EXEC
          const invocation = buildBwrapInvocation(cwd, shell, command, options.deniedReadPaths, {
            sandboxMode,
            networkPolicy: effectiveNetworkPolicy,
            egressProxy: egressProxyBinding,
            denyHostCredentialReads: options.denyHostCredentialReads,
            maskMissingProtectedFiles: options.maskMissingProtectedFiles,
            gitWriteAccess: effectiveGitWriteAccess,
            preCanonicalCwd: canonicalCwd,
            preResolvedDeniedReadTargets: resolvedSandboxDeniedTargets
          })
          spawnArgs = invocation.args
          bwrapCleanup = invocation.cleanup
          if (Object.keys(invocation.env).length > 0) {
            env = { ...env, ...invocation.env }
          }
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
          activeSandbox,
          canonicalCwd,
          gitWriteAccess: effectiveGitWriteAccess,
          onStdout,
          onStderr
        })
      } finally {
        bwrapCleanup?.()
        await sharedProxyHandle?.release()
        await ephemeralProxy?.close()
      }
    }
  }
}

export {
  buildEgressProxyEnv,
  createLocalBashOperations,
  resolveActiveBashSandbox,
  resolveSandboxPosture,
  type HardenedLocalBashOperationsOptions
}
