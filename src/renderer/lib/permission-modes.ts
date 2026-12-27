import type {
  ApprovalMode,
  OsSandboxBackend,
  SandboxMode,
  SandboxNetworkPolicy
} from '@mico/protocol'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'

export const PRIMARY_APPROVAL_MODES = ['ask', 'auto', 'turbo'] as const

export const ACCESS_LABELS = {
  'read-only': 'Read-only',
  'workspace-write': 'Workspace',
  'full-access': 'Full'
} as const satisfies Record<SandboxMode, string>

export const NETWORK_LABELS = {
  deny: 'Network blocked',
  'allowlist-proxy': 'Network allowlist only',
  unrestricted: 'Network unrestricted'
} as const satisfies Record<SandboxNetworkPolicy, string>

const APPROVAL_MODES = {
  ask: ['Request', 'Ask before changes unless preapproved.'],
  auto: [
    'Auto',
    'Approve routine edits and let AI review eligible actions. Set automatic delegation in Agents.'
  ],
  turbo: ['Turbo', 'Automate sandboxed tasks and edits.'],
  plan: ['Plan', 'Read and inspect before making changes.'],
  'dont-ask': ['Deny', 'Reject requests that need confirmation.']
} as const satisfies Record<ApprovalMode, readonly [string, string]>

export function approvalModeLabel(mode: ApprovalMode): string {
  return APPROVAL_MODES[mode][0]
}

export function approvalModeDescription(mode: ApprovalMode): string {
  return APPROVAL_MODES[mode][1]
}

const SANDBOX_LABELS = {
  seatbelt: 'macOS Seatbelt',
  bwrap: 'Linux bubblewrap',
  mxc: 'Microsoft MXC',
  none: 'Unavailable'
} as const satisfies Record<OsSandboxBackend, string>

export function sandboxLabel(backend: OsSandboxBackend): string {
  return SANDBOX_LABELS[backend]
}

export function sandboxNetworkPolicy(
  sandbox: AgentSettings['sandbox'],
  detected?: OsSandboxBackend
): SandboxNetworkPolicy {
  const mxc = sandbox.mode === 'mxc' || (sandbox.mode === 'auto' && detected === 'mxc')
  return mxc || sandbox.denyNetwork ? 'deny' : sandbox.networkPolicy
}

/** The installed backend can differ from the one required by the user. */
export function sandboxAvailability(
  sandbox?: AgentSettings['sandbox'],
  detected?: OsSandboxBackend
) {
  if (sandbox?.mode === 'none') return 'disabled'
  if (!detected) return 'checking'
  if (detected !== 'none' && (!sandbox || sandbox.mode === 'auto' || sandbox.mode === detected)) {
    return 'active'
  }
  return sandbox?.mode === 'mxc' || sandbox?.failClosed ? 'blocked' : 'fallback'
}

export function sandboxNotice(
  access: SandboxMode,
  approval: ApprovalMode,
  sandbox?: AgentSettings['sandbox'],
  detected?: OsSandboxBackend
): string | undefined {
  const fallback = approval === 'turbo' ? ' Turbo asks before running new scripts.' : ''
  if (access === 'full-access') {
    return `Commands run without a sandbox or network limits.${fallback}`
  }
  switch (sandboxAvailability(sandbox, detected)) {
    case 'disabled':
      return `Sandbox off. Commands can access files outside the workspace and use the network.${fallback}`
    case 'blocked':
      return sandbox?.mode === 'mxc'
        ? 'Microsoft MXC is unavailable. Commands are blocked until MXC is available or you change isolation.'
        : 'Shell commands are blocked because the sandbox is unavailable.'
    case 'fallback':
      return `No sandbox available. Commands run without workspace or network limits.${fallback}`
  }
  if (approval === 'turbo') {
    if (access === 'read-only') {
      return 'Turbo needs Workspace access to run commands and delegate edits automatically.'
    }
    if (sandbox && sandboxNetworkPolicy(sandbox, detected) === 'unrestricted') {
      return 'Turbo needs restricted network access to run commands automatically.'
    }
  }
  return undefined
}
