import type { PermissionMode } from '../contracts'
import type { ToolOperation } from './contract'
import type { ActiveBashSandbox } from './operations/types'
import type { WorkspacePath } from './path-policy'

type PermissionPolicyOptions = {
  permissionMode?: PermissionMode
  autoAllowSafeCommands?: boolean
  protectSensitiveReads?: boolean
  activeSandbox?: ActiveBashSandbox
  deniedReadPaths?: readonly string[]
}

function canAutoApprove(
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: PermissionPolicyOptions,
  hookAskReason?: string
): boolean {
  if (hookAskReason !== undefined) return false
  if (operation.kind === 'read-only') return true
  if (operation.kind === 'file-read') {
    if (target?.isDeniedRead) return false
    return !(options.protectSensitiveReads && target?.isSensitiveCredential)
  }
  if (
    options.permissionMode === 'acceptEdits' &&
    operation.kind === 'file-write' &&
    !target?.isProtected
  ) {
    return true
  }
  return Boolean(
    options.autoAllowSafeCommands &&
      operation.kind === 'command' &&
      (operation.intent === 'read_only' || operation.intent === 'workspace_verify')
  )
}

/**
 * Hardline Floor: determines whether an operation that was not auto-approved
 * may be evaluated by an optional permission classifier before prompting the user.
 * Never delegates hook-escalated calls, protected/sensitive writes, denied or
 * protected sensitive reads, or dangerous commands.
 */
function canDelegateToClassifier(
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: PermissionPolicyOptions,
  hookAskReason?: string
): boolean {
  if (hookAskReason !== undefined) return false
  if (
    operation.kind === 'file-read' &&
    Boolean(
      target?.isDeniedRead || (options.protectSensitiveReads && target?.isSensitiveCredential)
    )
  ) {
    return false
  }
  if (
    operation.kind === 'file-write' &&
    Boolean(target?.isProtected || target?.isSensitiveCredential || target?.isDeniedRead)
  ) {
    return false
  }
  if (operation.kind === 'command' && operation.intent === 'dangerous') {
    return false
  }
  return true
}

function formatCommandApprovalReason(
  activeSandbox: ActiveBashSandbox | undefined,
  riskNotice: string | undefined
): string {
  let base: string
  if (activeSandbox === 'seatbelt') {
    base =
      'This command runs inside the macOS Seatbelt sandbox (writes restricted to this workspace and temporary directories).'
  } else if (activeSandbox === 'bwrap') {
    base =
      'This command runs inside the Linux bubblewrap sandbox (writes restricted to this workspace and temporary directories).'
  } else {
    base =
      'This command runs on your computer without a sandbox and may access files outside this workspace.'
  }
  return riskNotice ? `${base} Risk notice: ${riskNotice}` : base
}

function buildApprovalReason(
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  hookAskReason?: string,
  options?: Pick<PermissionPolicyOptions, 'activeSandbox'>
): string {
  if (operation.kind === 'mcp') {
    return [
      'This sends the arguments to an external MCP server. It may access data or make changes outside the workspace.',
      hookAskReason?.trim()
    ]
      .filter(Boolean)
      .join(' ')
  }

  return (
    (hookAskReason !== undefined
      ? hookAskReason.trim() || 'A beforeToolCall hook requires your approval.'
      : undefined) ??
    (operation.kind === 'command'
      ? formatCommandApprovalReason(options?.activeSandbox, operation.riskNotice)
      : operation.kind === 'file-read'
        ? 'This operation reads a sensitive credential file and requires your approval.'
        : operation.kind === 'memory-write'
          ? `This operation changes persistent ${operation.scope} memory and requires your approval.`
          : target?.isProtected
            ? 'This operation changes a protected configuration path and requires your approval.'
            : 'This operation changes workspace files and requires your approval.')
  )
}

export { buildApprovalReason, canAutoApprove, canDelegateToClassifier }
export type { PermissionPolicyOptions }
