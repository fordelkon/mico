import { createHash } from 'node:crypto'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import {
  type ApprovalGrantRequest,
  type CodeModeEpochPhase,
  canonicalizeJson,
  type PermissionSessionRule
} from '@mico/protocol'

import type { CodeModeDeterministicConfig, CodeModeExecutionLimits } from '../contracts/limits'
import { computeCodeModeRuntimeFingerprint } from '../contracts/preludes'
import type { CodeModeUnifiedRpcRequest } from '../contracts/rpc'
import type { CodeModeReplayTaint, CodeModeStoreMutation } from '../ports/store'

const DEFAULT_MAX_REPLAY_EPOCHS = 8
const DEFAULT_DETERMINISTIC_SEED = 0x51a7f3c9
const DEFAULT_DETERMINISTIC_EPOCH_MS = 1_700_000_000_000

const PRIVATE_READ_TOOLS = new Set(['Read', 'Grep', 'ReadToolResult', 'SearchMemory', 'PlanEdits'])

type CodeModeReplayPhase = CodeModeEpochPhase

type CodeModeReplayTaintInput = {
  readonly privateRead?: boolean
  readonly untrustedIngested?: boolean
}

type CodeModeApprovedStepRecord = {
  readonly requestDigest: string
  readonly modifiedInput?: JsonObject
  readonly sessionRule?: PermissionSessionRule
  readonly grant?: ApprovalGrantRequest
}

type CodeModeReplayEntry = {
  /** Request order binds the RPC to its approval and its original arguments. */
  readonly seq: number
  /** One-based settlement order, including errors. Older logs only recorded request order. */
  readonly deliverySeq?: number
  readonly requestDigest: string
  readonly request: CodeModeUnifiedRpcRequest
  readonly value: JsonValue
  readonly isError: boolean
}

type CodeModePendingApprovalStep = {
  readonly seq: number
  readonly requestDigest: string
  readonly request: CodeModeUnifiedRpcRequest
  readonly reason?: string
}

/**
 * Durable/in-memory `cm_log` state aligned with `models/CodeModeApprovalReplay.tla`.
 *
 * Invariants preserved across epochs and crash recovery:
 * - `LogNeverShrinks`: `entries` is strictly append-only (1-indexed contiguous `seq`).
 * - `NoSilentTaintDowngrade`: `taint` latches monotonically `false -> true`.
 * - `CrashLeavesNoOrphanPending`: `pendingStep` is set iff `phase === 'paused_approval'`.
 * - `NoDirtyStoreOnPauseOrDeny`: `storeBuffer` is committed atomically ONLY on `completed`.
 */
type CodeModeReplayLog = {
  phase: CodeModeReplayPhase
  epoch: number
  readonly maxEpochs: number
  readonly fingerprint: string
  readonly deterministic: CodeModeDeterministicConfig
  readonly entries: CodeModeReplayEntry[]
  pendingStep?: CodeModePendingApprovalStep
  readonly approvedSteps: Map<number, CodeModeApprovedStepRecord>
  readonly deniedSteps: Map<number, string>
  taint: CodeModeReplayTaint
  readonly storeBuffer: CodeModeStoreMutation[]
  storeCommitted: boolean
}

type CreateReplayLogOptions = {
  readonly limits?: CodeModeExecutionLimits
  readonly runtimeKind?: string
  readonly deterministic?: CodeModeDeterministicConfig
  readonly maxEpochs?: number
  readonly initialTaint?: CodeModeReplayTaintInput
}

function normalizeRequestAsJson(request: CodeModeUnifiedRpcRequest): JsonObject {
  if (request.kind === 'tool') {
    const normalized: JsonObject = {
      kind: request.kind,
      toolName: request.toolName,
      args: request.args
    }
    if (request.namespace !== undefined) normalized.namespace = request.namespace
    if (request.method !== undefined) normalized.method = request.method
    return normalized
  }
  if (request.kind === 'agent' || request.kind === 'discover') {
    return {
      kind: request.kind,
      op: request.op,
      args: request.args
    }
  }
  const normalized: JsonObject = {
    kind: request.kind,
    op: request.op
  }
  if (request.key !== undefined) normalized.key = request.key
  if (request.value !== undefined) normalized.value = request.value
  if (request.prefix !== undefined) normalized.prefix = request.prefix
  return normalized
}

/**
 * Computes a collision-resistant canonical SHA-256 digest of a `CodeModeUnifiedRpcRequest`
 * so `cm_log` replay verifies exact RPC identity and argument equality.
 */
function computeRpcRequestDigest(request: CodeModeUnifiedRpcRequest): string {
  const canonical = canonicalizeJson(normalizeRequestAsJson(request))
  return createHash('sha256').update(canonical).digest('hex')
}

function mergeTaint(
  base: CodeModeReplayTaint,
  update: CodeModeReplayTaintInput | undefined
): CodeModeReplayTaint {
  if (update === undefined) return base
  const privateRead = base.privateRead || update.privateRead === true
  const untrustedIngested = base.untrustedIngested || update.untrustedIngested === true
  if (privateRead === base.privateRead && untrustedIngested === base.untrustedIngested) {
    return base
  }
  return { privateRead, untrustedIngested }
}

function applyTaint(log: CodeModeReplayLog, update: CodeModeReplayTaintInput | undefined): void {
  log.taint = mergeTaint(log.taint, update)
}

function defaultTaintForRequest(
  request: CodeModeUnifiedRpcRequest
): CodeModeReplayTaintInput | undefined {
  if (request.kind === 'tool') {
    if (PRIVATE_READ_TOOLS.has(request.toolName)) {
      return { privateRead: true }
    }
    if (request.toolName === 'CallMcpTool') {
      return { untrustedIngested: true }
    }
  }
  return undefined
}

function normalizeReplayOrder(entries: CodeModeReplayEntry[]): boolean {
  const legacy = entries[0]?.deliverySeq === undefined
  const deliveries = new Set<number>()
  for (const [index, { seq, deliverySeq }] of entries.entries()) {
    if (seq !== index + 1 || (deliverySeq === undefined) !== legacy) return false
    if (deliverySeq === undefined) continue
    if (!Number.isSafeInteger(deliverySeq)) return false
    if (deliverySeq < 1 || deliverySeq > entries.length || deliveries.has(deliverySeq)) return false
    deliveries.add(deliverySeq)
  }
  // Upgrade the entire valid prefix before any new settlements extend it.
  if (legacy) {
    for (const [index, entry] of entries.entries()) {
      entries[index] = { ...entry, deliverySeq: entry.seq }
    }
  }
  return true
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
    approvedSteps: new Map<number, CodeModeApprovedStepRecord>(),
    deniedSteps: new Map<number, string>(),
    taint: {
      privateRead: options.initialTaint?.privateRead === true,
      untrustedIngested: options.initialTaint?.untrustedIngested === true
    },
    storeBuffer: [],
    storeCommitted: false
  }
}

/**
 * Models `CrashRecover` from `CodeModeApprovalReplay.tla`:
 * clears any orphan `pendingStep` and moves active phases to `'interrupted'`
 * without shrinking `cm_log` entries, downgrading monotonic taint, or committing `storeBuffer`.
 */
function recoverCodeModeReplayLog(log: CodeModeReplayLog): CodeModeReplayLog {
  if (log.phase === 'running' || log.phase === 'paused_approval' || log.phase === 'replaying') {
    log.phase = 'interrupted'
    log.pendingStep = undefined
  }
  return log
}

export {
  applyTaint,
  type CodeModeApprovedStepRecord,
  type CodeModePendingApprovalStep,
  type CodeModeReplayEntry,
  type CodeModeReplayLog,
  type CodeModeReplayPhase,
  type CodeModeReplayTaint,
  type CodeModeReplayTaintInput,
  type CreateReplayLogOptions,
  computeRpcRequestDigest,
  createCodeModeReplayLog,
  DEFAULT_DETERMINISTIC_EPOCH_MS,
  DEFAULT_DETERMINISTIC_SEED,
  DEFAULT_MAX_REPLAY_EPOCHS,
  defaultTaintForRequest,
  mergeTaint,
  normalizeReplayOrder,
  normalizeRequestAsJson,
  recoverCodeModeReplayLog
}
