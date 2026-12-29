import { type ApprovalMode, usesAutomaticReview } from '@mico/protocol'

import type { ActiveBashSandbox, ToolOperation } from '../../ports/tool-contract'
import { isTier0ProtectedRelativePath, type WorkspacePath } from '../../workspace/fs/path-policy'
import { isKernelContainedForWorkspaceBash, type SandboxPosture } from '../sandbox/sandbox-posture'

type PermissionPolicyOptions = {
  approvalMode?: ApprovalMode
  sandboxPosture?: SandboxPosture
  autoAllowSafeCommands?: boolean
  protectSensitiveReads?: boolean
  activeSandbox?: ActiveBashSandbox
  deniedReadPaths?: readonly string[]
}

function resolveApprovalMode(options: PermissionPolicyOptions): ApprovalMode {
  return options.approvalMode ?? 'ask'
}

/** Full access bypasses the shell sandbox even if the host retained a backend. */
function resolveEffectiveBashSandbox(
  options?: Pick<PermissionPolicyOptions, 'activeSandbox' | 'sandboxPosture'>
): ActiveBashSandbox | undefined {
  if (options?.sandboxPosture?.mode === 'full-access') return 'none'
  return options?.activeSandbox ?? options?.sandboxPosture?.engine
}

function hasTier0OwnedPath(ownedPaths: readonly string[]): boolean {
  return ownedPaths.some((ownedPath) => isTier0ProtectedRelativePath(ownedPath))
}

// A narrower mode or a mandatory hook takes precedence over every source of
// automatic approval, including grants issued before the mode changed.
function requiresPerCallApproval(
  operation: ToolOperation,
  options: PermissionPolicyOptions,
  hookAskReason?: string
): boolean {
  if (hookAskReason !== undefined || operation.kind === 'unknown') return true
  if (operation.kind === 'command' && operation.gitWriteScope === 'config') return true
  if (options.approvalMode === 'plan') {
    return (
      operation.kind !== 'read-only' &&
      operation.kind !== 'file-read' &&
      !(operation.kind === 'command' && operation.intent === 'read_only')
    )
  }
  return (
    options.sandboxPosture?.mode === 'read-only' &&
    (operation.kind === 'file-write' || operation.kind === 'delegate-writable')
  )
}

function hasWorkspaceContainment(options: PermissionPolicyOptions): boolean {
  return (
    (options.activeSandbox === undefined ||
      options.activeSandbox === options.sandboxPosture?.engine) &&
    isKernelContainedForWorkspaceBash(options.sandboxPosture)
  )
}

// Test and build commands execute project code. Preserve the legacy opt-in for
// headless hosts that supply their own executor without reporting a posture.
function canReviewVerification(
  mode: ApprovalMode,
  options: PermissionPolicyOptions,
  requiresSandbox?: boolean
): boolean {
  return (
    hasWorkspaceContainment(options) ||
    (!requiresSandbox &&
      !usesAutomaticReview(mode) &&
      options.sandboxPosture === undefined &&
      options.activeSandbox === undefined)
  )
}

function canAutoApprove(
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: PermissionPolicyOptions,
  hookAskReason?: string
): boolean {
  if (requiresPerCallApproval(operation, options, hookAskReason)) return false
  if (target?.isDeniedRead) return false
  if (operation.kind === 'file-write' && (target?.isHardLocked || target?.isSensitiveCredential)) {
    return false
  }
  if (
    operation.kind === 'command' &&
    (operation.intent === 'dangerous' ||
      (operation.gitWriteScope !== undefined && operation.gitWriteScope !== 'none') ||
      operation.gitRemote === true)
  ) {
    return false
  }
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

  if (mode === 'plan') {
    return operation.kind === 'command' && operation.intent === 'read_only'
  }

  const automatic = usesAutomaticReview(mode)
  if (operation.kind === 'file-write') {
    return automatic && !target?.isProtected
  }
  if (operation.kind === 'command') {
    const allowSafe = automatic || options.autoAllowSafeCommands === true
    if (operation.intent === 'read_only') return allowSafe
    if (operation.intent === 'workspace_verify') {
      return (
        allowSafe && canReviewVerification(mode, options, operation.requiresSandboxForAutoApproval)
      )
    }
    return (
      mode === 'turbo' &&
      operation.intent === 'standard' &&
      options.sandboxPosture?.mode === 'workspace-write' &&
      hasWorkspaceContainment(options)
    )
  }
  if (operation.kind === 'delegate-writable') {
    return (
      mode === 'turbo' &&
      options.sandboxPosture?.mode === 'workspace-write' &&
      hasWorkspaceContainment(options) &&
      !hasTier0OwnedPath(operation.ownedPaths)
    )
  }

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
  if (requiresPerCallApproval(operation, options, hookAskReason)) return false
  const mode = resolveApprovalMode(options)
  // Headless callers may inject an explicit reviewer without selecting a mode.
  // An explicitly narrowed mode must take precedence over an inherited reviewer.
  if (options.approvalMode !== undefined && !usesAutomaticReview(mode)) return false
  if (
    operation.kind === 'command' &&
    (operation.intent === 'dangerous' ||
      operation.gitWriteScope === 'config' ||
      operation.gitRemote === true)
  ) {
    return false
  }
  if (operation.kind === 'command' && operation.intent === 'workspace_verify') {
    return canReviewVerification(mode, options, operation.requiresSandboxForAutoApproval)
  }
  if (
    usesAutomaticReview(mode) &&
    (operation.kind === 'command' || operation.kind === 'delegate-writable') &&
    !hasWorkspaceContainment(options)
  ) {
    return false
  }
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
  if (operation.kind === 'delegate-writable' && hasTier0OwnedPath(operation.ownedPaths)) {
    return false
  }
  return true
}

function formatCommandApprovalReason(
  activeSandbox: ActiveBashSandbox | undefined,
  operation: Extract<ToolOperation, { kind: 'command' }>,
  sandboxPosture?: SandboxPosture
): string {
  const sandbox =
    activeSandbox === 'seatbelt'
      ? 'macOS Seatbelt'
      : activeSandbox === 'bwrap'
        ? 'Linux bubblewrap'
        : activeSandbox === 'mxc'
          ? 'Windows MXC (offline)'
          : undefined
  let base: string
  if (sandbox) {
    if (operation.gitWriteScope === 'metadata' || operation.gitWriteScope === 'config') {
      if (sandboxPosture?.mode === 'read-only') {
        base = `Runs in the ${sandbox} sandbox in read-only mode; Git repository writes (.git) are blocked until access is switched to Workspace or Full access.`
      } else if (operation.gitWriteScope === 'metadata') {
        base = `Runs in the ${sandbox} sandbox with scoped write access to Git metadata (.git; hooks and config remain protected).`
      } else {
        base = `Runs in the ${sandbox} sandbox with scoped write access to Git metadata and config (.git; hooks remain protected).`
      }
    } else if (activeSandbox === 'mxc' && operation.gitInspection) {
      base = `Runs in the ${sandbox} sandbox with read-only access to the workspace and its Git metadata for this command.`
    } else {
      base = `Runs in the ${sandbox} sandbox.`
    }
    if (operation.gitRemote === true) {
      if (sandboxPosture?.networkPolicy === 'deny') {
        base +=
          ' Network access is set to Deny all, so remote Git operations will be blocked by the sandbox.'
      } else if (sandboxPosture?.networkPolicy === 'allowlist-proxy') {
        base +=
          ' Remote Git access is limited to allowed HTTPS domains; SSH keys and host credentials remain isolated.'
      } else {
        base += ' Host credentials (~/.ssh, Keychain) remain isolated inside the sandbox.'
      }
    }
  } else {
    base = 'Runs without a sandbox and can access files outside this workspace.'
  }
  return operation.riskNotice ? `${base} ${operation.riskNotice}` : base
}

function buildApprovalReason(
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  hookAskReason?: string,
  options?: Pick<PermissionPolicyOptions, 'activeSandbox' | 'sandboxPosture'>
): string {
  const hook = hookAskReason?.trim()
  if (operation.kind === 'mcp') {
    const base =
      'Sends arguments to an MCP server that may read or change data outside this workspace.'
    return hook ? `${base} ${hook}` : base
  }
  if (operation.kind === 'command') {
    const base = formatCommandApprovalReason(
      resolveEffectiveBashSandbox(options),
      operation,
      options?.sandboxPosture
    )
    return hook ? `${base} ${hook}` : base
  }
  if (hookAskReason !== undefined) return hook || 'A beforeToolCall hook requires your approval.'
  switch (operation.kind) {
    case 'file-read':
      return 'Reads a sensitive credential file.'
    case 'memory-write':
      return `Updates persistent ${operation.scope} memory.`
    case 'delegate-writable':
      return `Lets the ${operation.role} agent edit ${operation.ownedPaths.join(', ') || 'workspace files'}.`
    case 'file-write':
      if (target?.isSensitiveCredential) return 'Changes a file that may contain credentials.'
      return target?.isProtected ? 'Changes a protected project file.' : 'Changes workspace files.'
    case 'read-only':
      return 'Reads workspace data.'
    case 'unknown':
      return 'The effects of this tool are unknown.'
  }
}

export type { PermissionPolicyOptions }
export {
  buildApprovalReason,
  canAutoApprove,
  canDelegateToClassifier,
  requiresPerCallApproval,
  resolveApprovalMode,
  resolveEffectiveBashSandbox
}
