import type { ApprovalMode, OsSandboxBackend, SandboxMode } from '@mico/protocol'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'

export const PRIMARY_APPROVAL_MODES = ['ask', 'auto', 'turbo'] as const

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
  if (sandbox?.mode === 'none') {
    return `Sandbox off. Commands can access files outside the workspace.${fallback}`
  }
  if (sandbox?.mode === 'mxc' && detected !== undefined && detected !== 'mxc') {
    return 'Microsoft MXC is unavailable. Commands are blocked until MXC is available or you change isolation.'
  }
  if (detected === 'none') {
    return sandbox?.failClosed
      ? 'Shell commands are blocked because the sandbox is unavailable.'
      : `No sandbox available.${fallback}`
  }
  if (approval === 'turbo') {
    if (access === 'read-only') {
      return 'Turbo needs Workspace access to run commands and delegate edits automatically.'
    }
    if (detected !== 'mxc' && sandbox?.networkPolicy === 'unrestricted' && !sandbox.denyNetwork) {
      return 'Turbo needs restricted network access to run commands automatically.'
    }
  }
  return undefined
}
