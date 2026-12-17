import type { PermissionMode, ToolPermissionData } from '../contracts'
import { toolRequestKey, type ToolCall, type ToolErrorKind } from '@mico/agent-core'
import type { ToolOperation } from './contract'
import { resolveWorkspacePath, type WorkspacePath } from './path-policy'

class ToolPermissionDeniedError extends Error {
  readonly errorKind: ToolErrorKind = 'denied'

  constructor(message: string) {
    super(message)
    this.name = 'ToolPermissionDeniedError'
  }
}

type ToolApprovalRequest = Readonly<ToolCall> &
  Pick<ToolPermissionData, 'mcp'> & { cwd: string; reason: string }
type ToolPermissionOptions = {
  permissionMode?: PermissionMode
  requestApproval?: (request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean>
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
    target = await resolveWorkspacePath(cwd, fileOperation.path, { allowMissing })
  }
  if (hookAskReason === undefined) {
    if (operation.kind === 'read-only' || operation.kind === 'file-read') return
    if (
      options.permissionMode === 'acceptEdits' &&
      operation.kind === 'file-write' &&
      !target?.isProtected
    )
      return
  }
  const reason =
    operation.kind === 'mcp'
      ? [
          'This sends the arguments to an external MCP server. It may access data or make changes outside the workspace.',
          hookAskReason?.trim()
        ]
          .filter(Boolean)
          .join(' ')
      : ((hookAskReason !== undefined
          ? hookAskReason.trim() || 'A beforeToolCall hook requires your approval.'
          : undefined) ??
        (operation.kind === 'command'
          ? operation.riskNotice
            ? `This command runs on your computer without a sandbox and may access files outside this workspace. Risk notice: ${operation.riskNotice}`
            : 'This command runs on your computer without a sandbox and may access files outside this workspace.'
          : operation.kind === 'memory-write'
            ? `This operation changes persistent ${operation.scope} memory and requires your approval.`
            : target?.isProtected
              ? 'This operation changes a protected configuration path and requires your approval.'
              : 'This operation changes workspace files and requires your approval.'))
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
