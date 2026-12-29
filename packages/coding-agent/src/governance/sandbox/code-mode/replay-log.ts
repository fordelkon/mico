import { createHash } from 'node:crypto'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { ApprovalGrantRequest, PermissionSessionRule } from '@mico/protocol'

import {
  type CodeModeStoreMutation,
  type CodeModeStorePort,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES
} from '../../../ports/code-mode'
import {
  isUnifiedCodeModeRpcRequest,
  type CodeModeAnyRpcRequest,
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeHostBridge,
  type CodeModeRpcRequest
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

type CodeModeApprovedStepRecord = {
  readonly requestDigest: string
  readonly modifiedInput?: JsonObject
  readonly sessionRule?: PermissionSessionRule
  readonly grant?: ApprovalGrantRequest
}

type CodeModeStepApprovalDecision =
  | {
      readonly approved: true
      readonly modifiedInput?: JsonObject
      readonly sessionRule?: PermissionSessionRule
      readonly grant?: ApprovalGrantRequest
    }
  | {
      readonly approved: false
      readonly feedback?: string
    }

type CodeModeStepApprovalOutcome = boolean | CodeModeStepApprovalDecision

type CodeModeReplayEntry<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest> = {
  /** Request order binds the RPC to its approval and its original arguments. */
  readonly seq: number
  /** One-based settlement order, including errors. Older logs only recorded request order. */
  readonly deliverySeq?: number
  readonly requestDigest: string
  readonly request: TReq
  readonly value: JsonValue
  readonly isError: boolean
  readonly modifiedInput?: JsonObject
}

type CodeModePendingApprovalStep<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest> = {
  readonly seq: number
  readonly requestDigest: string
  readonly request: TReq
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
type CodeModeReplayLog<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest> = {
  phase: CodeModeReplayPhase
  epoch: number
  readonly maxEpochs: number
  readonly fingerprint: string
  readonly deterministic: CodeModeDeterministicConfig
  readonly entries: CodeModeReplayEntry<TReq>[]
  pendingStep?: CodeModePendingApprovalStep<TReq>
  readonly approvedSteps: Map<number, CodeModeApprovedStepRecord>
  readonly deniedSteps: Map<number, string>
  readonly taint: CodeModeReplayTaint
  readonly storeBuffer: CodeModeStoreMutation[]
  storeCommitted: boolean
}

type NormalizedApprovalCheck = {
  readonly needsApproval: boolean
  readonly reason?: string
}

type CodeModeApprovalCheckResult = boolean | NormalizedApprovalCheck

type CodeModeReplayInvokeContext = {
  readonly seq: number
  readonly requestDigest: string
  readonly preApproved?: CodeModeApprovedStepRecord
}

interface CodeModeReplayBridge<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest>
  extends CodeModeHostBridge<TReq> {
  invoke(
    request: TReq,
    signal: AbortSignal,
    context?: CodeModeReplayInvokeContext
  ): Promise<JsonValue>
  /**
   * Optional pre-execution approval predicate. Returning `true` or `{ needsApproval: true, reason }`
   * pauses and tears down the ephemeral QuickJS VM BEFORE invoking `invoke()`, upholding
   * `NoSideEffectBeforeApproval`.
   */
  needsApproval?: (
    request: TReq,
    context: {
      readonly seq: number
      readonly requestDigest: string
      readonly taint: Readonly<CodeModeReplayTaint>
    }
  ) => CodeModeApprovalCheckResult | Promise<CodeModeApprovalCheckResult>
  /**
   * Optional taint classifier applied when a live RPC commits so monotonic taint
   * latches durably into `cm_log`.
   */
  classifyTaint?: (request: TReq) => CodeModeReplayTaintInput | undefined
}

type CodeModeReplayLifecycleHooks<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest> = {
  readonly onEpochStart?: (epoch: number, phase: CodeModeReplayPhase) => void
  readonly onApprovalPaused?: (step: CodeModePendingApprovalStep<TReq>, epoch: number) => void
  readonly onRpcReplayed?: (entry: CodeModeReplayEntry<TReq>, epoch: number) => void
}

type CodeModeReplayOptions<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest> = {
  readonly limits?: CodeModeExecutionLimits
  readonly signal: AbortSignal
  readonly replayLog?: CodeModeReplayLog<TReq>
  readonly maxEpochs?: number
  readonly deterministic?: CodeModeDeterministicConfig
  readonly initialTaint?: CodeModeReplayTaintInput
  readonly store?: CodeModeStorePort
  readonly hooks?: CodeModeReplayLifecycleHooks<TReq>
  readonly requestStepApproval?: (
    step: CodeModePendingApprovalStep<TReq>,
    signal: AbortSignal
  ) => Promise<CodeModeStepApprovalOutcome>
}

type CodeModeReplayResult<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest> = {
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
  readonly log: CodeModeReplayLog<TReq>
}

type CreateReplayLogOptions = {
  readonly limits?: CodeModeExecutionLimits
  readonly runtimeKind?: string
  readonly deterministic?: CodeModeDeterministicConfig
  readonly maxEpochs?: number
  readonly initialTaint?: CodeModeReplayTaintInput
}

function normalizeReplayOrder<TReq extends CodeModeAnyRpcRequest>(
  entries: CodeModeReplayEntry<TReq>[]
): boolean {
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

function formatRpcRequestLabel(request: CodeModeAnyRpcRequest): string {
  if (isUnifiedCodeModeRpcRequest(request)) {
    if (request.kind === 'tool') return `tool:${request.toolName}`
    if (request.kind === 'agent') return `agents.${request.op}`
    if (request.kind === 'discover') return `discover.${request.op}`
    return `store.${request.op}`
  }
  return `${request.namespace}.${request.method}`
}

class CodeModeApprovalPauseError<
  TReq extends CodeModeAnyRpcRequest = CodeModeAnyRpcRequest
> extends Error {
  readonly request: TReq
  readonly reason?: string

  constructor(request: TReq, reason?: string) {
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

function normalizeRequestAsJson(request: CodeModeAnyRpcRequest): JsonObject {
  if (isUnifiedCodeModeRpcRequest(request)) {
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
 * Computes a collision-resistant canonical SHA-256 digest of any `CodeModeAnyRpcRequest`
 * so `cm_log` replay verifies exact RPC identity and argument equality.
 */
function computeRpcRequestDigest(request: CodeModeAnyRpcRequest): string {
  const canonical = canonicalizeJsonValue(normalizeRequestAsJson(request))
  return createHash('sha256').update(canonical).digest('hex')
}

function defaultTaintForRequest(
  request: CodeModeAnyRpcRequest
): CodeModeReplayTaintInput | undefined {
  if (isUnifiedCodeModeRpcRequest(request)) {
    if (request.kind === 'tool') {
      if (
        request.toolName === 'Read' ||
        request.toolName === 'Grep' ||
        request.toolName === 'ReadToolResult' ||
        request.toolName === 'SearchMemory' ||
        request.toolName === 'PlanEdits'
      ) {
        return { privateRead: true }
      }
      if (request.toolName === 'CallMcpTool') {
        return { untrustedIngested: true }
      }
    }
    return undefined
  }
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

function normalizeStepApprovalOutcome(
  outcome: CodeModeStepApprovalOutcome
): CodeModeStepApprovalDecision {
  if (outcome === true) return { approved: true }
  if (outcome === false) return { approved: false }
  return outcome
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

function createCodeModeReplayLog<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest>(
  options: CreateReplayLogOptions = {}
): CodeModeReplayLog<TReq> {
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
function recoverCodeModeReplayLog<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest>(
  log: CodeModeReplayLog<TReq>
): CodeModeReplayLog<TReq> {
  if (log.phase === 'running' || log.phase === 'paused_approval' || log.phase === 'replaying') {
    log.phase = 'interrupted'
    log.pendingStep = undefined
  }
  return log
}

interface WorkingStoreMetrics {
  readonly entryBytes: Map<string, number>
  totalBytes: number
}

const workingStoreMetricsCache = new WeakMap<Map<string, JsonValue>, WorkingStoreMetrics>()

function measureStoreValueBytes(key: string, value: JsonValue): number {
  return Buffer.byteLength(key, 'utf8') + Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function getWorkingStoreMetrics(workingStore: Map<string, JsonValue>): WorkingStoreMetrics {
  const existing = workingStoreMetricsCache.get(workingStore)
  if (existing !== undefined && existing.entryBytes.size === workingStore.size) {
    return existing
  }
  const entryBytes = new Map<string, number>()
  let totalBytes = 0
  for (const [key, value] of workingStore.entries()) {
    const bytes = measureStoreValueBytes(key, value)
    entryBytes.set(key, bytes)
    totalBytes += bytes
  }
  const computed: WorkingStoreMetrics = { entryBytes, totalBytes }
  workingStoreMetricsCache.set(workingStore, computed)
  return computed
}

function deleteFromWorkingStore(workingStore: Map<string, JsonValue>, key: string): boolean {
  const existed = workingStore.delete(key)
  if (!existed) return false
  const existing = workingStoreMetricsCache.get(workingStore)
  if (existing !== undefined) {
    const removedBytes = existing.entryBytes.get(key)
    if (removedBytes !== undefined) {
      existing.entryBytes.delete(key)
      existing.totalBytes = Math.max(0, existing.totalBytes - removedBytes)
    }
  }
  return true
}

function validateAndStageStoreSet(
  workingStore: Map<string, JsonValue>,
  key: string,
  value: JsonValue
): void {
  if (key.length === 0 || key.length > 256) {
    throw new Error('store.set key must be a non-empty string up to 256 characters.')
  }
  const serializedValueBytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
  if (serializedValueBytes > MAX_CODE_MODE_STORE_KEY_BYTES) {
    throw new Error(
      `store.set value for "${key}" exceeds the ${MAX_CODE_MODE_STORE_KEY_BYTES / 1024} KiB per-key limit.`
    )
  }
  const metrics = getWorkingStoreMetrics(workingStore)
  const previousBytes = metrics.entryBytes.get(key)
  const nextCount = previousBytes !== undefined ? workingStore.size : workingStore.size + 1
  if (nextCount > MAX_CODE_MODE_STORE_KEYS) {
    throw new Error(
      `store.set exceeded maximum branch key limit (${MAX_CODE_MODE_STORE_KEYS} keys).`
    )
  }
  const nextEntryBytes = Buffer.byteLength(key, 'utf8') + serializedValueBytes
  const totalBytes = metrics.totalBytes - (previousBytes ?? 0) + nextEntryBytes
  if (totalBytes > MAX_CODE_MODE_STORE_TOTAL_BYTES) {
    throw new Error(
      `store.set exceeded maximum branch store size (${MAX_CODE_MODE_STORE_TOTAL_BYTES / 1024} KiB).`
    )
  }
  workingStore.set(key, value)
  metrics.entryBytes.set(key, nextEntryBytes)
  metrics.totalBytes = totalBytes
}

export {
  type CodeModeApprovalCheckResult,
  CodeModeApprovalPauseError,
  type CodeModeApprovedStepRecord,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  CodeModeReplayDivergenceError,
  type CodeModeReplayEntry,
  type CodeModeReplayErrorKind,
  type CodeModeReplayInvokeContext,
  type CodeModeReplayLifecycleHooks,
  type CodeModeReplayLog,
  type CodeModeReplayOptions,
  type CodeModeReplayPhase,
  type CodeModeReplayResult,
  type CodeModeReplayTaint,
  type CodeModeReplayTaintInput,
  type CodeModeStepApprovalDecision,
  type CodeModeStepApprovalOutcome,
  type CreateReplayLogOptions,
  computeRpcRequestDigest,
  createCodeModeReplayLog,
  DEFAULT_DETERMINISTIC_EPOCH_MS,
  DEFAULT_DETERMINISTIC_SEED,
  DEFAULT_MAX_REPLAY_EPOCHS,
  defaultTaintForRequest,
  deleteFromWorkingStore,
  formatRpcRequestLabel,
  isJsonString,
  latchMonotonicTaint,
  normalizeApprovalCheck,
  normalizeReplayOrder,
  normalizeRequestAsJson,
  normalizeStepApprovalOutcome,
  recoverCodeModeReplayLog,
  validateAndStageStoreSet
}
