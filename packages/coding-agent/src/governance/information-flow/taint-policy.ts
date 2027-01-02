import type { SessionSensitivityTier } from '../../ports/session-store'
import { PRIVATE_LOCAL_READ_TOOLS, WORKSPACE_READ_TOOLS } from '../../ports/tool-capabilities'
import type { ToolOperation } from '../../ports/tool-contract'
import { isNetworkContained, type SandboxPosture } from '../sandbox-posture'
import { type BashNetworkDirection, extractBashNetworkDirection } from '../shell'

type IfcTaintFlags = {
  readonly privateDataRead: boolean
  readonly untrustedExternalIngested: boolean
}

type IfcSinkClass =
  | 'local_readonly'
  | 'local_mutating'
  | 'external_readonly_sink'
  | 'external_write_sink'
  | 'hard_guardrail_memory_write'

type IfcTaintObservation = Partial<IfcTaintFlags>

type ClassifyIfcSinkInput = {
  readonly toolName: string
  readonly operation?: ToolOperation
  /** Defaults to `true` (fail-closed open-world) for MCP calls when omitted. */
  readonly isOpenWorldMcp?: boolean
  /** Defaults to `false` (fail-closed write) for MCP calls when omitted. */
  readonly isReadOnlyMcp?: boolean
  readonly bashNetworkDirection?: BashNetworkDirection
  readonly command?: string
  readonly memoryEnforcement?: string
}

type EvaluateIfcSinkPolicyInput = ClassifyIfcSinkInput & {
  readonly taint: IfcTaintFlags
  readonly sinkClass?: IfcSinkClass
  readonly sandboxPosture?: SandboxPosture
}

type IfcSinkPolicyDecision =
  | {
      readonly decision: 'allow'
      readonly sinkClass: IfcSinkClass
    }
  | {
      readonly decision: 'ask'
      readonly sinkClass: IfcSinkClass
      readonly reason: string
      readonly hardline: boolean
    }
  | {
      readonly decision: 'block'
      readonly sinkClass: IfcSinkClass
      readonly reason: string
    }

type ScopedTaintState = {
  readonly sensitivityTier: SessionSensitivityTier
  readonly untrustedExternalIngested: boolean
  readonly taintedTurnId?: string
  readonly untrustedOrigin?: string
  readonly declassifiedAtTx?: number
}

type TaintSinkGateDecision = {
  readonly action: 'block' | 'ask'
  readonly reason: string
}

type EvaluateTaintSinkGateInput = ClassifyIfcSinkInput & {
  readonly taint: ScopedTaintState
  readonly sandboxPosture?: SandboxPosture
  readonly currentTurnId?: string
}

type ObserveTaintAfterToolInput = Pick<
  ClassifyIfcSinkInput,
  'toolName' | 'operation' | 'isOpenWorldMcp' | 'bashNetworkDirection'
> & {
  readonly taint: ScopedTaintState
  readonly isSensitiveCredentialRead?: boolean
  readonly secretRedacted?: boolean
  readonly isLocalReadBash?: boolean
  readonly untrustedOrigin?: string
  readonly turnId?: string
}

type DeclassifyOnHumanBoundaryOptions = {
  readonly declassifiedAtTx?: number
  readonly includeSecrets?: boolean
}

type SinkOutcome =
  | { readonly decision: 'allow'; readonly sinkClass: IfcSinkClass }
  | { readonly decision: 'block'; readonly sinkClass: IfcSinkClass }
  | { readonly decision: 'ask'; readonly sinkClass: IfcSinkClass; readonly hardline: boolean }

const SENSITIVITY_RANK = {
  none: 0,
  workspace_source: 1,
  sensitive_secret: 2
} as const satisfies Readonly<Record<SessionSensitivityTier, number>>

function maxSensitivityTier(
  left: SessionSensitivityTier,
  right: SessionSensitivityTier
): SessionSensitivityTier {
  return SENSITIVITY_RANK[right] > SENSITIVITY_RANK[left] ? right : left
}

function createInitialScopedTaintState(): ScopedTaintState {
  return {
    sensitivityTier: 'none',
    untrustedExternalIngested: false
  }
}

function isBashCall(input: ClassifyIfcSinkInput): boolean {
  return input.operation?.kind === 'command' || input.toolName === 'Bash'
}

function isMcpCall(input: ClassifyIfcSinkInput): boolean {
  return input.operation?.kind === 'mcp' || input.toolName === 'CallMcpTool'
}

/** Session and replay track different tool sets, but share file and closed-world MCP reads. */
function isPrivateLocalRead(input: ClassifyIfcSinkInput, readTools: ReadonlySet<string>): boolean {
  return (
    readTools.has(input.toolName) ||
    input.operation?.kind === 'file-read' ||
    (isMcpCall(input) && input.isOpenWorldMcp === false)
  )
}

/**
 * Classifies a tool invocation into a sink-scoped Information Flow Control (IFC) class:
 * - `hard_guardrail_memory_write`: persistent guardrail memory writes.
 * - `external_readonly_sink`: open-world read-only MCP calls or inbound-only Bash network reads.
 * - `external_write_sink`: open-world mutating/unannotated MCP calls or outbound/bidirectional Bash.
 * - `local_readonly`: local read-only operations and closed-world read-only MCP calls.
 * - `local_mutating`: local writes, closed-world mutating MCP calls, and non-network mutating Bash.
 */
function classifyIfcSink(input: ClassifyIfcSinkInput): IfcSinkClass {
  if (
    (input.toolName === 'RememberMemory' || input.operation?.kind === 'memory-write') &&
    input.memoryEnforcement === 'hard_guardrail'
  ) {
    return 'hard_guardrail_memory_write'
  }

  if (isMcpCall(input)) {
    const isOpenWorld = input.isOpenWorldMcp !== false
    const isReadOnly = input.isReadOnlyMcp === true
    if (!isOpenWorld) {
      return isReadOnly ? 'local_readonly' : 'local_mutating'
    }
    return isReadOnly ? 'external_readonly_sink' : 'external_write_sink'
  }

  if (isBashCall(input)) {
    const precomputedDirection =
      input.operation?.kind === 'command' ? input.operation.analyzed?.networkDirection : undefined
    const direction =
      input.bashNetworkDirection ??
      precomputedDirection ??
      (input.command !== undefined ? extractBashNetworkDirection(input.command) : 'none')
    if (direction === 'outbound' || direction === 'both') {
      return 'external_write_sink'
    }
    if (direction === 'inbound') {
      return 'external_readonly_sink'
    }
    if (input.operation?.kind === 'command' && input.operation.intent === 'read_only') {
      return 'local_readonly'
    }
    return 'local_mutating'
  }

  if (input.operation?.kind === 'read-only' || input.operation?.kind === 'file-read') {
    return 'local_readonly'
  }

  if (PRIVATE_LOCAL_READ_TOOLS.has(input.toolName)) {
    return 'local_readonly'
  }

  return 'local_mutating'
}

function resolveSinkOutcome(
  input: ClassifyIfcSinkInput & {
    readonly sinkClass?: IfcSinkClass
    readonly sandboxPosture?: SandboxPosture
  },
  taint: IfcTaintFlags
): SinkOutcome {
  const sinkClass = input.sinkClass ?? classifyIfcSink(input)
  const { privateDataRead, untrustedExternalIngested } = taint

  if (sinkClass === 'hard_guardrail_memory_write') {
    return untrustedExternalIngested
      ? { decision: 'block', sinkClass }
      : { decision: 'allow', sinkClass }
  }

  if (sinkClass === 'local_readonly' || sinkClass === 'local_mutating') {
    return { decision: 'allow', sinkClass }
  }

  if (!privateDataRead || !untrustedExternalIngested) {
    return { decision: 'allow', sinkClass }
  }

  if (isBashCall(input) && isNetworkContained(input.sandboxPosture)) {
    return { decision: 'allow', sinkClass }
  }

  return {
    decision: 'ask',
    sinkClass,
    hardline: sinkClass !== 'external_readonly_sink'
  }
}

/**
 * Evaluates sink-scoped Lethal Trifecta IFC policy for 2-boolean RunCode replay taint:
 * - `hard_guardrail_memory_write` under `untrustedExternalIngested`: hard `'block'`.
 * - `external_readonly_sink` under dual taint: interactive `'ask'` (`hardline: false`).
 * - `external_write_sink` under dual taint: mandatory `'ask'` with `hardline: true`.
 * - Kernel network-contained Bash commands (`networkPolicy !== 'unrestricted'`) are allowed.
 */
function evaluateIfcSinkPolicy(input: EvaluateIfcSinkPolicyInput): IfcSinkPolicyDecision {
  const outcome = resolveSinkOutcome(input, input.taint)
  if (outcome.decision === 'allow') return outcome
  if (outcome.decision === 'block') {
    return {
      decision: 'block',
      sinkClass: outcome.sinkClass,
      reason:
        'IFC policy block: untrusted external context cannot save hard_guardrail enforcement memories.'
    }
  }
  return {
    decision: 'ask',
    sinkClass: outcome.sinkClass,
    hardline: outcome.hardline,
    reason:
      outcome.sinkClass === 'external_readonly_sink'
        ? 'IFC sink guard: session has read private data and ingested untrusted external output before calling a read-only external sink (which may still leak parameters via URL or query arguments). Confirm to proceed.'
        : 'IFC hardline sink guard: session has read private data and ingested untrusted external output before calling an external write/outbound sink. Explicit user approval is required.'
  }
}

/** Derives monotonic IFC taint updates for a RunCode tool invocation. */
function observeIfcTaintUpdate(
  input: ClassifyIfcSinkInput & { readonly sinkClass?: IfcSinkClass }
): IfcTaintObservation {
  const sinkClass = input.sinkClass ?? classifyIfcSink(input)
  if (sinkClass === 'external_readonly_sink' || sinkClass === 'external_write_sink') {
    return { untrustedExternalIngested: true }
  }
  if (isPrivateLocalRead(input, PRIVATE_LOCAL_READ_TOOLS)) {
    return { privateDataRead: true }
  }
  return {}
}

/** Project 3-tier session sensitivity onto the shared sink policy for session tool hooks. */
function evaluateTaintSinkGate(
  input: EvaluateTaintSinkGateInput
): TaintSinkGateDecision | undefined {
  const { taint, currentTurnId } = input
  const priorWorkspaceRead =
    taint.sensitivityTier === 'workspace_source' &&
    currentTurnId !== undefined &&
    taint.taintedTurnId !== undefined &&
    taint.taintedTurnId !== currentTurnId

  const outcome = resolveSinkOutcome(input, {
    privateDataRead: taint.sensitivityTier !== 'none' && !priorWorkspaceRead,
    untrustedExternalIngested: taint.untrustedExternalIngested
  })
  if (outcome.decision === 'allow') return undefined
  if (outcome.decision === 'block') {
    return {
      action: 'block',
      reason:
        'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
    }
  }

  // A session observes inbound shell output after execution. Replay additionally reviews
  // inbound requests before dispatch because their query arguments may carry private data.
  if (isBashCall(input)) {
    if (outcome.sinkClass === 'external_readonly_sink') return undefined
    return {
      action: 'ask',
      reason:
        'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an outbound network shell command. Confirm carefully before allowing.'
    }
  }

  return {
    action: 'ask',
    reason:
      outcome.sinkClass === 'external_readonly_sink'
        ? 'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an open-world MCP tool (which can exfiltrate data via URL or query parameters). Confirm carefully before allowing.'
        : 'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an external write MCP tool. Confirm carefully before allowing.'
  }
}

/**
 * Pure taint transition after a completed tool execution:
 * - Elevates `sensitivityTier` to `'sensitive_secret'` on Tier-0 credential reads, `SearchMemory`,
 *   or redacted secret outputs; or to `'workspace_source'` on ordinary workspace/local reads.
 * - Latches `untrustedExternalIngested` on open-world MCP calls or inbound untrusted Bash commands.
 */
function observeTaintAfterTool(input: ObserveTaintAfterToolInput): ScopedTaintState {
  const {
    taint,
    toolName,
    isSensitiveCredentialRead,
    secretRedacted,
    isOpenWorldMcp,
    bashNetworkDirection,
    isLocalReadBash,
    untrustedOrigin,
    turnId
  } = input

  let candidateTier: SessionSensitivityTier = taint.sensitivityTier
  if (isSensitiveCredentialRead || secretRedacted || toolName === 'SearchMemory') {
    candidateTier = maxSensitivityTier(candidateTier, 'sensitive_secret')
  } else if (
    isPrivateLocalRead(input, WORKSPACE_READ_TOOLS) ||
    (toolName === 'Bash' && isLocalReadBash === true)
  ) {
    candidateTier = maxSensitivityTier(candidateTier, 'workspace_source')
  }

  const inbound = bashNetworkDirection === 'inbound' || bashNetworkDirection === 'both'
  const newlyUntrusted = isOpenWorldMcp || inbound
  const nextUntrusted = taint.untrustedExternalIngested || newlyUntrusted
  const changed =
    candidateTier !== taint.sensitivityTier || nextUntrusted !== taint.untrustedExternalIngested

  const origin = untrustedOrigin ?? (inbound ? 'bash:inbound' : undefined)
  return {
    ...taint,
    sensitivityTier: candidateTier,
    untrustedExternalIngested: nextUntrusted,
    ...(changed && turnId !== undefined && { taintedTurnId: turnId }),
    ...(newlyUntrusted && origin !== undefined && { untrustedOrigin: origin })
  }
}

/**
 * Clears transient `workspace_source` sensitivity and prior-turn untrusted ingestion
 * at an explicit new human turn boundary or after human confirmation, while keeping
 * unreviewed `sensitive_secret` reads guarded unless `includeSecrets: true` is set.
 */
function declassifyOnHumanBoundary(
  taint: ScopedTaintState,
  options: DeclassifyOnHumanBoundaryOptions = {}
): ScopedTaintState {
  const preserveSecrets =
    taint.sensitivityTier === 'sensitive_secret' && options.includeSecrets !== true
  const declassifiedAtTx = options.declassifiedAtTx ?? taint.declassifiedAtTx
  return {
    sensitivityTier: preserveSecrets ? 'sensitive_secret' : 'none',
    untrustedExternalIngested: false,
    ...(declassifiedAtTx !== undefined && { declassifiedAtTx })
  }
}

export {
  classifyIfcSink,
  createInitialScopedTaintState,
  declassifyOnHumanBoundary,
  evaluateIfcSinkPolicy,
  evaluateTaintSinkGate,
  maxSensitivityTier,
  observeIfcTaintUpdate,
  observeTaintAfterTool,
  type ClassifyIfcSinkInput,
  type DeclassifyOnHumanBoundaryOptions,
  type EvaluateIfcSinkPolicyInput,
  type EvaluateTaintSinkGateInput,
  type IfcSinkClass,
  type IfcSinkPolicyDecision,
  type IfcTaintFlags,
  type IfcTaintObservation,
  type ObserveTaintAfterToolInput,
  type ScopedTaintState,
  type TaintSinkGateDecision
}
