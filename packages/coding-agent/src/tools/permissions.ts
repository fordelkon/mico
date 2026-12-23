import type { PermissionMode, ToolPermissionData } from '../contracts'
import { toolRequestKey, type ToolCall, type ToolErrorKind } from '@mico/agent-core'
import type { ToolOperation } from './contract'
import type { ActiveBashSandbox } from './operations/types'
import { buildApprovalReason, canAutoApprove } from './permission-policy'
import { resolveWorkspacePath, type WorkspacePath } from './path-policy'

class ToolPermissionDeniedError extends Error {
  readonly errorKind: ToolErrorKind = 'denied'

  constructor(message: string) {
    super(message)
    this.name = 'ToolPermissionDeniedError'
  }
}

type ToolApprovalRequest = Readonly<ToolCall> &
  Pick<ToolPermissionData, 'mcp' | 'intent'> & { cwd: string; reason: string }
type ToolPermissionOptions = {
  permissionMode?: PermissionMode
  requestApproval?: (request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean>
  /**
   * When true, strictly validated `read_only` and `workspace_verify` Bash commands run
   * without prompting. Dangerous commands always require explicit approval (or block).
   */
  autoAllowSafeCommands?: boolean
  /**
   * When true, commands classified as `dangerous` are hard-blocked before requesting
   * approval, even when an auto-approving host callback is configured.
   */
  blockDangerousCommands?: boolean
  /**
   * When true, `file-read` calls targeting sensitive credential files (`.env`, `.env.*`,
   * `.npmrc`, `.yarnrc*`, `.netrc`, `.pypirc`) require explicit approval.
   */
  protectSensitiveReads?: boolean
  /**
   * Active OS sandbox enforcing Bash execution (`'seatbelt'`, `'bwrap'`, or `'none'`).
   * Used to produce accurate command approval reasons.
   */
  activeSandbox?: ActiveBashSandbox
  /**
   * Files or directories denied for reading (`Read`, `Grep`, `Glob`). Matching paths are
   * hard-blocked before requesting approval.
   */
  deniedReadPaths?: readonly string[]
}

/** One workspace tool set belongs to a single turn attempt, including its nested reads. */
function rememberDenials(
  request: ToolPermissionOptions['requestApproval']
): ToolPermissionOptions['requestApproval'] {
  if (!request) return undefined
  const denied = new Set<string>()
  return async (call, signal) => {
    const key = toolRequestKey(call.toolName, call.input)
    if (denied.has(key)) return false
    const approved = await request(call, signal)
    if (!approved && !signal.aborted) denied.add(key)
    return approved
  }
}

async function authorizeTool(
  call: ToolCall,
  cwd: string,
  signal: AbortSignal,
  operation: ToolOperation,
  options: ToolPermissionOptions,
  hookAskReason?: string
): Promise<void> {
  signal.throwIfAborted()
  const fileOperation =
    operation.kind === 'file-read' || operation.kind === 'file-write' ? operation : undefined
  const allowMissing = operation.kind === 'file-write' && operation.allowMissing
  let target: WorkspacePath | undefined
  if (fileOperation) {
    target = await resolveWorkspacePath(cwd, fileOperation.path, {
      allowMissing,
      deniedReadPaths: operation.kind === 'file-read' ? options.deniedReadPaths : undefined
    })
  }
  if (operation.kind === 'file-read' && target?.isDeniedRead) {
    throw new ToolPermissionDeniedError(
      `Blocked read of denied path in ${call.toolName}. The path is restricted by deniedReadPaths policy and the operation was not executed.`
    )
  }
  if (
    operation.kind === 'command' &&
    operation.intent === 'dangerous' &&
    options.blockDangerousCommands
  ) {
    const notice = operation.riskNotice ? ` Risk notice: ${operation.riskNotice}` : ''
    throw new ToolPermissionDeniedError(
      `Blocked dangerous command in ${call.toolName}.${notice} The operation was not executed.`
    )
  }
  if (canAutoApprove(operation, target, options, hookAskReason)) return
  const reason = buildApprovalReason(operation, target, hookAskReason, options)
  if (!options.requestApproval)
    throw new ToolPermissionDeniedError(
      `Permission required for ${call.toolName}. No approval interface is available; the operation was not executed.`
    )
  const request: ToolApprovalRequest = {
    ...call,
    cwd,
    reason
  }
  if (operation.kind === 'mcp') request.mcp = operation.server
  if (operation.kind === 'command' && operation.intent !== undefined) {
    request.intent = operation.intent
  }
  const approved = await options.requestApproval(request, signal)
  signal.throwIfAborted()
  if (!approved)
    throw new ToolPermissionDeniedError(
      `Permission denied by the user for ${call.toolName}. The operation was not executed. Do not repeat this operation during this turn.`
    )
  await target?.revalidate()
}

export {
  authorizeTool,
  rememberDenials,
  ToolPermissionDeniedError,
  type ToolPermissionOptions,
  type ToolApprovalRequest
}
