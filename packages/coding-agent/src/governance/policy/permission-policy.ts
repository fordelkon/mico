import {
  type ApprovalMode,
  fromLegacyPermissionMode,
  normalizeLegacyPermissionMode,
  type PermissionMode
} from '@mico/protocol'

import type { ActiveBashSandbox, ToolOperation } from '../../ports/tool-contract'
import { isTier0ProtectedRelativePath, type WorkspacePath } from '../../workspace/fs/path-policy'
import { isKernelContainedForWorkspaceBash, type SandboxPosture } from '../sandbox/sandbox-posture'

type PermissionPolicyOptions = {
  permissionMode?: PermissionMode
  approvalMode?: ApprovalMode
  sandboxPosture?: SandboxPosture
  autoAllowSafeCommands?: boolean
  protectSensitiveReads?: boolean
  activeSandbox?: ActiveBashSandbox
  deniedReadPaths?: readonly string[]
}

function resolveApprovalMode(options: PermissionPolicyOptions): ApprovalMode {
  if (options.approvalMode !== undefined) return options.approvalMode
  return fromLegacyPermissionMode(normalizeLegacyPermissionMode(options.permissionMode))
    .approvalMode
}

function hasTier0OwnedPath(ownedPaths: readonly string[]): boolean {
  return ownedPaths.some((ownedPath) => isTier0ProtectedRelativePath(ownedPath))
}

function canAutoApprove(
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: PermissionPolicyOptions,
  hookAskReason?: string
): boolean {
  if (hookAskReason !== undefined) return false
  if (target?.isDeniedRead) return false
  if (operation.kind === 'file-write' && (target?.isHardLocked || target?.isSensitiveCredential)) {
    return false
  }
  if (operation.kind === 'command' && operation.intent === 'dangerous') return false
  if (
    operation.kind === 'file-read' &&
    options.protectSensitiveReads &&
    target?.isSensitiveCredential
  ) {
    return false
  }

  if (operation.kind === 'read-only') return true
  if (operation.kind === 'file-read') return true

  const mode = resolveApprovalMode(options)
  const isReadOnlySandbox = options.sandboxPosture?.mode === 'read-only'

  if (mode === 'plan') {
    return operation.kind === 'command' && operation.intent === 'read_only'
  }

  if (mode === 'dont-ask' || mode === 'ask') {
    return Boolean(
      options.autoAllowSafeCommands &&
        operation.kind === 'command' &&
        (operation.intent === 'read_only' || operation.intent === 'workspace_verify')
    )
  }

  if (mode === 'accept-edits') {
    if (operation.kind === 'file-write' && !target?.isProtected && !isReadOnlySandbox) {
      return true
    }
    return Boolean(
      options.autoAllowSafeCommands &&
        operation.kind === 'command' &&
        (operation.intent === 'read_only' || operation.intent === 'workspace_verify')
    )
  }

  // Containment-First `auto` mode:
  if (operation.kind === 'file-write') {
    return !target?.isProtected && !isReadOnlySandbox
  }
  if (operation.kind === 'command') {
    if (operation.intent === 'read_only' || operation.intent === 'workspace_verify') {
      return true
    }
    if (
      operation.intent === 'standard' &&
      isKernelContainedForWorkspaceBash(options.sandboxPosture)
    ) {
      return true
    }
    return false
  }
  if (operation.kind === 'delegate-writable') {
    return (
      !isReadOnlySandbox &&
      isKernelContainedForWorkspaceBash(options.sandboxPosture) &&
      !hasTier0OwnedPath(operation.ownedPaths)
    )
  }

  // Tier-1 manifest writes (`target.isProtected`), out-of-sandbox commands, MCP calls,
  // memory writes, and unknown operations fall through to grants / Auto-Classifier.
  return false
}

/**
 * Hardline Floor: determines whether an operation that was not auto-approved
 * may be evaluated by an optional permission classifier before prompting the user.
 * Unblocks Tier-1 manifest writes (`package.json`, `Cargo.toml`, `Makefile`, `.github/**`,
 * `AGENTS.md`, `DESIGN.md`) while keeping Tier-0 (`isHardLocked`), sensitive credentials,
 * denied reads, hook-escalated calls, and dangerous commands strictly off-limits.
 */
function canDelegateToClassifier(
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: PermissionPolicyOptions,
  hookAskReason?: string
): boolean {
  if (hookAskReason !== undefined) return false
  if (resolveApprovalMode(options) === 'plan') return false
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
    Boolean(target?.isHardLocked || target?.isSensitiveCredential || target?.isDeniedRead)
  ) {
    return false
  }
  if (operation.kind === 'command' && operation.intent === 'dangerous') {
    return false
  }
  if (operation.kind === 'delegate-writable' && hasTier0OwnedPath(operation.ownedPaths)) {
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
  options?: Pick<PermissionPolicyOptions, 'activeSandbox' | 'sandboxPosture'>
): string {
  if (operation.kind === 'mcp') {
    return [
      'This sends the arguments to an external MCP server. It may access data or make changes outside the workspace.',
      hookAskReason?.trim()
    ]
      .filter(Boolean)
      .join(' ')
  }

  const effectiveSandbox = options?.activeSandbox ?? options?.sandboxPosture?.engine

  return (
    (hookAskReason !== undefined
      ? hookAskReason.trim() || 'A beforeToolCall hook requires your approval.'
      : undefined) ??
    (operation.kind === 'command'
      ? formatCommandApprovalReason(effectiveSandbox, operation.riskNotice)
      : operation.kind === 'file-read'
        ? 'This operation reads a sensitive credential file and requires your approval.'
        : operation.kind === 'memory-write'
          ? `This operation changes persistent ${operation.scope} memory and requires your approval.`
          : operation.kind === 'delegate-writable'
            ? `This delegates writable access (${operation.role}) to workspace paths (${operation.ownedPaths.join(', ') || 'workspace'}) and requires your approval.`
            : target?.isProtected
              ? 'This operation changes a protected configuration path and requires your approval.'
              : 'This operation changes workspace files and requires your approval.')
  )
}

export type { PermissionPolicyOptions }
export { buildApprovalReason, canAutoApprove, canDelegateToClassifier, resolveApprovalMode }
