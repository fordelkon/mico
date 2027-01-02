const CODE_MODE_POLICIES = ['off', 'hybrid', 'code-only'] as const
const MAX_CODE_PROGRAM_CHARS = 16_384
const MAX_CODE_PROGRAM_RESULT_BYTES = 16 * 1024
const CODE_MODE_NAMESPACES = [
  'tools',
  'ws',
  'obs',
  'mem',
  'skills',
  'mcp',
  'agents',
  'tasks',
  'store'
] as const
const CODE_MODE_INNER_CALL_STATUSES = [
  'running',
  'replayed',
  'paused_approval',
  'completed',
  'denied',
  'blocked',
  'failed'
] as const
const CODE_MODE_EPOCH_PHASES = [
  'idle',
  'running',
  'paused_approval',
  'replaying',
  'completed',
  'denied',
  'failed',
  'interrupted'
] as const

type CodeModeLoadout = (typeof CODE_MODE_POLICIES)[number]
type CodeModeNamespace = (typeof CODE_MODE_NAMESPACES)[number]
type CodeModeInnerCallStatus = (typeof CODE_MODE_INNER_CALL_STATUSES)[number]
type CodeModeEpochPhase = (typeof CODE_MODE_EPOCH_PHASES)[number]

type CodeModeInput = {
  code: string
  timeoutMs?: number
}

type CodeModeInnerCallRecord = {
  seq: number
  toolCallId: string
  namespace: CodeModeNamespace
  method: string
  toolName: string
  status: CodeModeInnerCallStatus
  replayed?: boolean
  startedAt: number
  finishedAt?: number
  durationMs?: number
  approvalId?: string
  summary?: string
  error?: string
}

type CodeModeMetrics = {
  runtimeKind: string
  epochsRun: number
  rpcCalls: number
  liveRpcCalls: number
  replayedRpcCalls: number
  blockedRpcCalls: number
  durationMs: number
  consoleBytes: number
  consoleTruncated: boolean
  rawResultBytes: number
  selectedResultBytes: number
  spillHandle?: string
}

type CodeModeExecutionEvent =
  | {
      type: 'epoch_start'
      toolCallId: string
      epoch: number
      phase: CodeModeEpochPhase
      timestamp: number
    }
  | {
      type: 'inner_call'
      toolCallId: string
      epoch: number
      call: CodeModeInnerCallRecord
      timestamp: number
    }
  | {
      type: 'console'
      toolCallId: string
      epoch: number
      stream: 'stdout' | 'stderr'
      chunk: string
      timestamp: number
    }
  | {
      type: 'approval_paused'
      toolCallId: string
      epoch: number
      seq: number
      approvalId: string
      toolName: string
      reason?: string
      timestamp: number
    }
  | {
      type: 'completed'
      toolCallId: string
      epoch: number
      phase: CodeModeEpochPhase
      metrics: CodeModeMetrics
      error?: string
      timestamp: number
    }

function hasMutatedWorkspaceFlag<T>(details: T): boolean {
  if (Object.prototype.toString.call(details) !== '[object Object]') return false
  // SAFETY: Only read the candidate mutatedWorkspace property after confirming an object value.
  const candidate = details as { readonly mutatedWorkspace?: boolean }
  return Object.hasOwn(candidate, 'mutatedWorkspace') && candidate.mutatedWorkspace === true
}

export type {
  CodeModeEpochPhase,
  CodeModeExecutionEvent,
  CodeModeInnerCallRecord,
  CodeModeInnerCallStatus,
  CodeModeInput,
  CodeModeLoadout,
  CodeModeMetrics,
  CodeModeNamespace
}
export {
  CODE_MODE_EPOCH_PHASES,
  CODE_MODE_INNER_CALL_STATUSES,
  CODE_MODE_NAMESPACES,
  CODE_MODE_POLICIES,
  hasMutatedWorkspaceFlag,
  MAX_CODE_PROGRAM_CHARS,
  MAX_CODE_PROGRAM_RESULT_BYTES
}
