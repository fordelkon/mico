import { type CodeModeUnifiedRpcRequest, formatRpcRequestLabel } from './rpc'

class CodeModeApprovalPauseError extends Error {
  readonly request: CodeModeUnifiedRpcRequest
  readonly reason?: string

  constructor(request: CodeModeUnifiedRpcRequest, reason?: string) {
    super(reason ?? `Approval required before executing ${formatRpcRequestLabel(request)}.`)
    this.name = 'CodeModeApprovalPauseError'
    this.request = request
    if (reason !== undefined) this.reason = reason
  }
}

class CodeModeReplayDivergenceError extends Error {
  readonly seq: number
  readonly expectedDigest: string
  readonly actualDigest: string

  constructor(message: string, seq: number, expectedDigest: string, actualDigest: string) {
    super(message)
    this.name = 'CodeModeReplayDivergenceError'
    this.seq = seq
    this.expectedDigest = expectedDigest
    this.actualDigest = actualDigest
  }
}

export { CodeModeApprovalPauseError, CodeModeReplayDivergenceError }
