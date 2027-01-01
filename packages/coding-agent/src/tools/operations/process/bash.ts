import {
  createEgressProxy,
  type EgressProxy,
  type EgressProxyLease,
  type TcpEgressProxy
} from '../../../governance/sandbox/egress-proxy'
import {
  DEFAULT_DEV_ALLOWLIST_DOMAINS,
  workspaceBashBlockReason,
  type SandboxMode,
  type SandboxPosture
} from '../../../governance/sandbox/sandbox-posture'
import {
  buildBwrapEgressEnv as buildEgressProxyEnv,
  LINUX_BWRAP_EXEC,
  buildBwrapInvocation,
  isBwrapAvailable
} from '../sandbox/bwrap'
import { isMxcAvailable, runMxc } from '../sandbox/mxc'
import type { ActiveBashSandbox, GitWriteScope } from '../../../ports/tool-contract'
import { prepareShellCommand, runShellCommand } from './child'
import type {
  BashOperations,
  EgressProxyEndpoint,
  LocalBashOperationsOptions,
  LocalBashSandboxMode
} from '../types'
import { macToolPath } from '../toolchains/macos'
import {
  canonicalizePath,
  resolveSandboxReadTargets,
  resolveDeniedReadTargets,
  resolveEffectiveNetworkPolicy
} from '../sandbox/paths'
import { MACOS_SANDBOX_EXEC, buildSeatbeltProfile, isSeatbeltAvailable } from '../sandbox/seatbelt'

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

const REUSABLE_EGRESS_PROXY_IDLE_CLOSE_MS = 60_000

function resolveActiveBashSandbox(
  mode: LocalBashSandboxMode,
  hasCustomSpawner = false
): ActiveBashSandbox {
  if (mode === 'mxc' || (mode === 'auto' && process.platform === 'win32')) {
    return !hasCustomSpawner && isMxcAvailable() ? 'mxc' : 'none'
  }
  if (mode === 'seatbelt' || (mode === 'auto' && process.platform === 'darwin')) {
    return hasCustomSpawner || isSeatbeltAvailable() ? 'seatbelt' : 'none'
  }
  if (mode === 'bwrap' || (mode === 'auto' && process.platform === 'linux')) {
    return hasCustomSpawner || isBwrapAvailable() ? 'bwrap' : 'none'
  }
  return 'none'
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
  const posture = resolveSandboxPosture(options)
  const {
    engine: activeSandbox,
    mode: sandboxMode,
    networkPolicy: effectiveNetworkPolicy
  } = posture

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
    async exec(command, cwd, execution) {
      const { signal, gitWriteAccess } = execution
      if (signal.aborted) throw new Error('Command aborted')
      const blocked = workspaceBashBlockReason(posture)
      if (blocked) throw new Error(blocked)

      const effectiveGitWriteAccess: GitWriteScope =
        sandboxMode === 'read-only' ? 'none' : (gitWriteAccess ?? 'none')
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

      let bwrapCleanup: (() => void) | undefined
      try {
        const invocation = prepareShellCommand(command, options.inheritEnv)
        const { env, shell } = invocation
        if (activeSandbox !== 'bwrap' && effectiveNetworkPolicy === 'allowlist-proxy') {
          Object.assign(env, buildEgressProxyEnv(egressProxyBinding))
        }
        const isolated = activeSandbox === 'seatbelt' || activeSandbox === 'bwrap'
        const resolvedSandboxDeniedTargets = isolated
          ? resolveSandboxReadTargets(options.deniedReadPaths, cwd, {
              denyHostCredentialReads: options.denyHostCredentialReads,
              preCanonicalCwd: canonicalCwd
            })
          : undefined

        if (process.platform === 'darwin') {
          const macDeniedTargets =
            resolvedSandboxDeniedTargets ??
            resolveDeniedReadTargets(options.deniedReadPaths, cwd, canonicalCwd)
          env.PATH = await macToolPath(
            env,
            canonicalCwd,
            options.macToolBins,
            macDeniedTargets,
            true
          )
          if (signal.aborted) throw new Error('Command aborted')
        }
        if (isolated) {
          env.GIT_OPTIONAL_LOCKS = '0'
          env.GIT_TERMINAL_PROMPT = '0'
          if (effectiveGitWriteAccess === 'config') env.GIT_TEMPLATE_DIR ??= ''
          const sandboxOptions = {
            sandboxMode,
            networkPolicy: effectiveNetworkPolicy,
            egressProxy: egressProxyBinding,
            denyHostCredentialReads: options.denyHostCredentialReads,
            gitWriteAccess: effectiveGitWriteAccess,
            preCanonicalCwd: canonicalCwd,
            preResolvedDeniedReadTargets: resolvedSandboxDeniedTargets
          }
          if (activeSandbox === 'seatbelt') {
            invocation.executable = MACOS_SANDBOX_EXEC
            invocation.args = [
              '-p',
              buildSeatbeltProfile(cwd, {
                ...sandboxOptions,
                deniedReadPaths: options.deniedReadPaths
              }),
              shell.executable,
              ...shell.arguments,
              command
            ]
          } else {
            const bwrap = buildBwrapInvocation(cwd, shell, command, options.deniedReadPaths, {
              ...sandboxOptions,
              maskMissingProtectedFiles: options.maskMissingProtectedFiles
            })
            invocation.executable = LINUX_BWRAP_EXEC
            invocation.args = bwrap.args
            bwrapCleanup = bwrap.cleanup
            Object.assign(env, bwrap.env)
          }
        }

        return await runShellCommand(
          invocation,
          cwd,
          options,
          { ...execution, gitWriteAccess: effectiveGitWriteAccess },
          activeSandbox,
          canonicalCwd
        )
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
