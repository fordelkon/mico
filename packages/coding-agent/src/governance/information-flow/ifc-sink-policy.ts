import { type IfcTaintFlags, PRIVATE_LOCAL_READ_TOOLS } from '@mico/protocol'
import type { ToolOperation } from '../../ports/tool-contract'
import { isNetworkContained, type SandboxPosture } from '../sandbox/sandbox-posture'
import { type BashNetworkDirection, extractBashNetworkDirection } from '../shell'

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

/**
 * Evaluates sink-scoped Lethal Trifecta IFC policy:
 * - `hard_guardrail_memory_write` under `untrustedExternalIngested`: hard `'block'`.
 * - `external_readonly_sink` under dual taint (`privateDataRead && untrustedExternalIngested`):
 *   interactive `'ask'` (`hardline: false`) — NEVER an unappealable hard block so loops over
 *   read-only external APIs can request consent and continue cleanly.
 * - `external_write_sink` under dual taint: mandatory `'ask'` with `hardline: true`.
 * - Kernel network-contained Bash commands (`networkPolicy !== 'unrestricted'`) cannot exfiltrate
 *   over the network and are allowed without false-positive prompts.
 */
function evaluateIfcSinkPolicy(input: EvaluateIfcSinkPolicyInput): IfcSinkPolicyDecision {
  const sinkClass = input.sinkClass ?? classifyIfcSink(input)
  const { privateDataRead, untrustedExternalIngested } = input.taint

  if (sinkClass === 'hard_guardrail_memory_write') {
    if (untrustedExternalIngested) {
      return {
        decision: 'block',
        sinkClass,
        reason:
          'IFC policy block: untrusted external context cannot save hard_guardrail enforcement memories.'
      }
    }
    return { decision: 'allow', sinkClass }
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

  if (sinkClass === 'external_readonly_sink') {
    return {
      decision: 'ask',
      sinkClass,
      hardline: false,
      reason:
        'IFC sink guard: session has read private data and ingested untrusted external output before calling a read-only external sink (which may still leak parameters via URL or query arguments). Confirm to proceed.'
    }
  }

  return {
    decision: 'ask',
    sinkClass,
    hardline: true,
    reason:
      'IFC hardline sink guard: session has read private data and ingested untrusted external output before calling an external write/outbound sink. Explicit user approval is required.'
  }
}

/** Derives monotonic IFC taint updates for a tool invocation. */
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

export {
  classifyIfcSink,
  evaluateIfcSinkPolicy,
  isBashCall,
  isPrivateLocalRead,
  observeIfcTaintUpdate,
  type ClassifyIfcSinkInput,
  type EvaluateIfcSinkPolicyInput,
  type IfcSinkClass,
  type IfcSinkPolicyDecision,
  type IfcTaintFlags,
  type IfcTaintObservation
}
