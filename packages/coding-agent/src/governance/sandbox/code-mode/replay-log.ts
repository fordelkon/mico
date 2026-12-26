import { createHash } from 'node:crypto'
import type { JsonObject, JsonValue } from '@mico/ai-providers'

import type {
  CodeModeDeterministicConfig,
  CodeModeErrorKind,
  CodeModeExecutionLimits,
  CodeModeHostBridge,
  CodeModeRpcRequest
} from './types'
import { computeCodeModeRuntimeFingerprint, isJsonString } from './vm-runtime'

const DEFAULT_MAX_REPLAY_EPOCHS = 8
const DEFAULT_DETERMINISTIC_SEED = 0x51a7f3c9
const DEFAULT_DETERMINISTIC_EPOCH_MS = 1_700_000_000_000

type CodeModeReplayPhase =
  | 'idle'
  | 'running'
  | 'paused_approval'
  | 'replaying'
  | 'completed'
  | 'denied'
  | 'failed'
  | 'interrupted'

type CodeModeReplayErrorKind = CodeModeErrorKind | 'denied' | 'divergence'

type CodeModeReplayTaint = {
  privateRead: boolean
  untrustedIngested: boolean
}

type CodeModeReplayTaintInput = {
  readonly privateRead?: boolean
  readonly untrustedIngested?: boolean
}

type CodeModeReplayEntry = {
  readonly seq: number
  readonly requestDigest: string
  readonly request: CodeModeRpcRequest
  readonly value: JsonValue
  readonly isError: boolean
}

type CodeModePendingApprovalStep = {
  readonly seq: number
  readonly requestDigest: string
  readonly request: CodeModeRpcRequest
  readonly reason?: string
}

/**
 * Durable/in-memory `cm_log` state aligned with `models/CodeModeApprovalReplay.tla`.
 *
 * Invariants preserved across epochs and crash recovery:
 * - `LogNeverShrinks`: `entries` is strictly append-only (1-indexed contiguous `seq`).
 * - `NoSilentTaintDowngrade`: `taint` latches monotonically `false -> true`.
 * - `CrashLeavesNoOrphanPending`: `pendingStep` is set iff `phase === 'paused_approval'`.
 */
type CodeModeReplayLog = {
  phase: CodeModeReplayPhase
  epoch: number
  readonly maxEpochs: number
  readonly fingerprint: string
  readonly deterministic: CodeModeDeterministicConfig
  readonly entries: CodeModeReplayEntry[]
  pendingStep?: CodeModePendingApprovalStep
  readonly approvedSteps: Map<number, string>
  readonly deniedSteps: Map<number, string>
  readonly taint: CodeModeReplayTaint
}

type NormalizedApprovalCheck = {
  readonly needsApproval: boolean
  readonly reason?: string
}

type CodeModeApprovalCheckResult = boolean | NormalizedApprovalCheck

interface CodeModeReplayBridge extends CodeModeHostBridge {
  /**
   * Optional pre-execution approval predicate. Returning `true` or `{ needsApproval: true, reason }`
   * pauses and tears down the ephemeral QuickJS VM BEFORE invoking `invoke()`, upholding
   * `NoSideEffectBeforeApproval`.
   */
  needsApproval?: (
    request: CodeModeRpcRequest,
    context: { readonly seq: number; readonly requestDigest: string }
  ) => CodeModeApprovalCheckResult | Promise<CodeModeApprovalCheckResult>
  /**
   * Optional taint classifier applied when a live RPC commits so monotonic taint
   * latches durably into `cm_log`.
   */
  classifyTaint?: (request: CodeModeRpcRequest) => CodeModeReplayTaintInput | undefined
}

type CodeModeReplayOptions = {
  readonly limits?: CodeModeExecutionLimits
  readonly signal: AbortSignal
  readonly replayLog?: CodeModeReplayLog
  readonly maxEpochs?: number
  readonly deterministic?: CodeModeDeterministicConfig
  readonly initialTaint?: CodeModeReplayTaintInput
  readonly requestStepApproval?: (
    step: CodeModePendingApprovalStep,
    signal: AbortSignal
  ) => Promise<boolean>
}

type CodeModeReplayResult = {
  readonly ok: boolean
  readonly phase: CodeModeReplayPhase
  readonly value?: JsonValue
  readonly error?: string
  readonly errorKind?: CodeModeReplayErrorKind
  readonly consoleOutput: string
  readonly consoleTruncated: boolean
  readonly rpcCalls: number
  readonly liveRpcCalls: number
  readonly replayedRpcCalls: number
  readonly epochsRun: number
  readonly durationMs: number
  readonly log: CodeModeReplayLog
}

type CreateReplayLogOptions = {
  readonly limits?: CodeModeExecutionLimits
  readonly runtimeKind?: string
  readonly deterministic?: CodeModeDeterministicConfig
  readonly maxEpochs?: number
  readonly initialTaint?: CodeModeReplayTaintInput
}

class CodeModeApprovalPauseError extends Error {
  readonly request: CodeModeRpcRequest
  readonly reason?: string

  constructor(request: CodeModeRpcRequest, reason?: string) {
    super(reason ?? `Approval required before executing ${request.namespace}.${request.method}.`)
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

function isPlainJsonObject(value: JsonValue): value is JsonObject {
  return Object.prototype.toString.call(value) === '[object Object]'
}

function canonicalizeJsonValue(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJsonValue).join(',')}]`
  }
  if (isPlainJsonObject(value)) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalizeJsonValue(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function normalizeRequestAsJson(request: CodeModeRpcRequest): JsonObject {
  if (request.namespace === 'ws') {
    return { namespace: request.namespace, method: request.method, args: request.args }
  }
  if (request.namespace === 'obs') {
    if (request.method === 'search') {
      const normalized: JsonObject = {
        namespace: request.namespace,
        method: request.method,
        query: request.query
      }
      if (request.limit !== undefined) normalized.limit = request.limit
      return normalized
    }
    if (request.method === 'readLines') {
      return {
        namespace: request.namespace,
        method: request.method,
        handle: request.handle,
        start: request.start,
        end: request.end
      }
    }
    return {
      namespace: request.namespace,
      method: request.method,
      handle: request.handle,
      pattern: request.pattern
    }
  }
  if (request.namespace === 'mem' || request.namespace === 'skills') {
    return { namespace: request.namespace, method: request.method, args: request.args }
  }
  if (request.method === 'search') {
    return { namespace: request.namespace, method: request.method, args: request.args }
  }
  return {
    namespace: request.namespace,
    method: request.method,
    serverId: request.serverId,
    tool: request.tool,
    args: request.args
  }
}

/**
 * Computes a collision-resistant canonical SHA-256 digest of a `CodeModeRpcRequest`
 * so `cm_log` replay verifies exact RPC identity and argument equality.
 */
function computeRpcRequestDigest(request: CodeModeRpcRequest): string {
  const canonical = canonicalizeJsonValue(normalizeRequestAsJson(request))
  return createHash('sha256').update(canonical).digest('hex')
}

function defaultTaintForRequest(request: CodeModeRpcRequest): CodeModeReplayTaintInput | undefined {
  if (request.namespace === 'ws' && (request.method === 'read' || request.method === 'grep')) {
    return { privateRead: true }
  }
  if (request.namespace === 'obs' || request.namespace === 'mem') {
    return { privateRead: true }
  }
  if (request.namespace === 'mcp' && request.method === 'call') {
    return { untrustedIngested: true }
  }
  return undefined
}

function latchMonotonicTaint(
  target: CodeModeReplayTaint,
  update: CodeModeReplayTaintInput | undefined
): void {
  if (update === undefined) return
  if (update.privateRead === true) target.privateRead = true
  if (update.untrustedIngested === true) target.untrustedIngested = true
}

function normalizeApprovalCheck(result: CodeModeApprovalCheckResult): NormalizedApprovalCheck {
  if (result === true) return { needsApproval: true }
  if (result === false) return { needsApproval: false }
  return result
}

function resolveDeterministicConfig(
  limits: CodeModeExecutionLimits | undefined,
  explicit: CodeModeDeterministicConfig | undefined
): CodeModeDeterministicConfig {
  const chosen = explicit ?? limits?.deterministic
  return {
    seed: Math.trunc(chosen?.seed ?? DEFAULT_DETERMINISTIC_SEED) >>> 0,
    baseEpochMs: Math.trunc(chosen?.baseEpochMs ?? DEFAULT_DETERMINISTIC_EPOCH_MS)
  }
}

function createCodeModeReplayLog(options: CreateReplayLogOptions = {}): CodeModeReplayLog {
  const deterministic = resolveDeterministicConfig(options.limits, options.deterministic)
  const effectiveLimits: CodeModeExecutionLimits = {
    ...options.limits,
    deterministic,
    pauseTimeoutDuringRpc: options.limits?.pauseTimeoutDuringRpc ?? true
  }
  const fingerprint = computeCodeModeRuntimeFingerprint(effectiveLimits, options.runtimeKind)
  const maxEpochs = Math.max(1, Math.trunc(options.maxEpochs ?? DEFAULT_MAX_REPLAY_EPOCHS))
  return {
    phase: 'idle',
    epoch: 0,
    maxEpochs,
    fingerprint,
    deterministic,
    entries: [],
    approvedSteps: new Map<number, string>(),
    deniedSteps: new Map<number, string>(),
    taint: {
      privateRead: options.initialTaint?.privateRead === true,
      untrustedIngested: options.initialTaint?.untrustedIngested === true
    }
  }
}

/**
 * Models `CrashRecover` from `CodeModeApprovalReplay.tla`:
 * clears any orphan `pendingStep` and moves active phases to `'interrupted'`
 * without shrinking `cm_log` entries or downgrading monotonic taint.
 */
function recoverCodeModeReplayLog(log: CodeModeReplayLog): CodeModeReplayLog {
  if (log.phase === 'running' || log.phase === 'paused_approval' || log.phase === 'replaying') {
    log.phase = 'interrupted'
    log.pendingStep = undefined
  }
  return log
}

export {
  type CodeModeApprovalCheckResult,
  CodeModeApprovalPauseError,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  CodeModeReplayDivergenceError,
  type CodeModeReplayEntry,
  type CodeModeReplayErrorKind,
  type CodeModeReplayLog,
  type CodeModeReplayOptions,
  type CodeModeReplayPhase,
  type CodeModeReplayResult,
  type CodeModeReplayTaint,
  type CodeModeReplayTaintInput,
  type CreateReplayLogOptions,
  computeRpcRequestDigest,
  createCodeModeReplayLog,
  DEFAULT_DETERMINISTIC_EPOCH_MS,
  DEFAULT_DETERMINISTIC_SEED,
  DEFAULT_MAX_REPLAY_EPOCHS,
  defaultTaintForRequest,
  isJsonString,
  latchMonotonicTaint,
  normalizeApprovalCheck,
  recoverCodeModeReplayLog
}
