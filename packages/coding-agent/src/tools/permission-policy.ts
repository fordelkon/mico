import type { PermissionMode } from '../contracts'
import type { ToolOperation } from './contract'
import type { WorkspacePath } from './path-policy'

type PermissionPolicyOptions = {
  permissionMode?: PermissionMode
  autoAllowSafeCommands?: boolean
  protectSensitiveReads?: boolean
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

function buildApprovalReason(
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  hookAskReason?: string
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
      ? operation.riskNotice
        ? `This command runs on your computer without a sandbox and may access files outside this workspace. Risk notice: ${operation.riskNotice}`
        : 'This command runs on your computer without a sandbox and may access files outside this workspace.'
      : operation.kind === 'file-read'
        ? 'This operation reads a sensitive credential file and requires your approval.'
        : operation.kind === 'memory-write'
          ? `This operation changes persistent ${operation.scope} memory and requires your approval.`
          : target?.isProtected
            ? 'This operation changes a protected configuration path and requires your approval.'
            : 'This operation changes workspace files and requires your approval.')
  )
}

export { buildApprovalReason, canAutoApprove }
export type { PermissionPolicyOptions }
