import type { OsSandboxBackend, SandboxMode, SandboxNetworkPolicy } from '@mico/protocol'

type SandboxPosture = {
  engine: OsSandboxBackend
  /** Retain an unmet request so a local executor can distinguish it from explicit 'none'. */
  unavailableBackend?: Exclude<OsSandboxBackend, 'none'> | 'auto'
  mode: SandboxMode
  networkPolicy: SandboxNetworkPolicy
  failClosed: boolean
  allowlistDomains: readonly string[]
  inWorktree: boolean
}

const DEFAULT_DEV_ALLOWLIST_DOMAINS = [
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'proxy.golang.org',
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com'
] as const

function hasActiveKernelEngine(posture?: SandboxPosture): boolean {
  return (
    posture !== undefined &&
    (posture.engine === 'seatbelt' ||
      posture.engine === 'bwrap' ||
      (posture.engine === 'mxc' && posture.networkPolicy === 'deny' && posture.failClosed))
  )
}

function isWorkspaceBashBlocked(
  posture?: SandboxPosture
): posture is SandboxPosture & Required<Pick<SandboxPosture, 'unavailableBackend'>> {
  return (
    posture?.failClosed === true &&
    posture.mode !== 'full-access' &&
    posture.engine === 'none' &&
    posture.unavailableBackend !== undefined
  )
}

/**
 * Returns true iff workspace Bash execution is enclosed by an active OS kernel sandbox
 * in a non-full-access filesystem mode with restricted network egress.
 */
function isKernelContainedForWorkspaceBash(posture?: SandboxPosture): boolean {
  if (!hasActiveKernelEngine(posture) || posture === undefined) return false
  const filesystemContained = posture.mode === 'workspace-write' || posture.mode === 'read-only'
  const networkContained =
    posture.networkPolicy === 'deny' || posture.networkPolicy === 'allowlist-proxy'
  return filesystemContained && networkContained
}

/**
 * Returns true iff an active OS kernel sandbox enforces non-unrestricted
 * network isolation (`deny` or `allowlist-proxy`).
 */
function isNetworkContained(posture?: SandboxPosture): boolean {
  if (!hasActiveKernelEngine(posture) || posture === undefined) return false
  return posture.networkPolicy !== 'unrestricted'
}

export {
  DEFAULT_DEV_ALLOWLIST_DOMAINS,
  isKernelContainedForWorkspaceBash,
  isNetworkContained,
  isWorkspaceBashBlocked,
  type OsSandboxBackend,
  type SandboxMode,
  type SandboxNetworkPolicy,
  type SandboxPosture
}
