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

function workspaceBashBlockReason(posture?: SandboxPosture): string | undefined {
  if (!isWorkspaceBashBlocked(posture)) return undefined
  const mode = posture.unavailableBackend
  const reason = `OS sandbox "${mode}" was requested with failClosed enabled.`
  if (mode === 'mxc' || (mode === 'auto' && process.platform === 'win32')) {
    return `${reason} Check Windows BaseContainer support and the installed Microsoft MXC runtime. No command ran.`
  }
  if (mode === 'seatbelt') {
    return `${reason} The macOS sandbox executable /usr/bin/sandbox-exec is unavailable. No command ran.`
  }
  if (mode === 'bwrap') {
    return `${reason} Check that Linux bubblewrap (bwrap) is installed and usable. No command ran.`
  }
  return `${reason} No supported OS sandbox is available. No command ran.`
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
  workspaceBashBlockReason,
  type OsSandboxBackend,
  type SandboxMode,
  type SandboxNetworkPolicy,
  type SandboxPosture
}
