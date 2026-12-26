import type { SessionSensitivityTier } from '../../ports/governance-store'
import type { ToolOperation } from '../../ports/tool-contract'
import { isNetworkContained, type SandboxPosture } from '../sandbox/sandbox-posture'

type MutableScopedTaintState = {
  sensitivityTier: SessionSensitivityTier
  untrustedExternalIngested: boolean
  taintedTurnId?: string
  untrustedOrigin?: string
  declassifiedAtTx?: number
}

type ScopedTaintState = Readonly<MutableScopedTaintState>

type TaintSinkGateDecision =
  | { readonly action: 'block'; readonly reason: string }
  | { readonly action: 'ask'; readonly reason: string }

type EvaluateTaintSinkGateInput = {
  readonly taint: ScopedTaintState
  readonly toolName: string
  readonly operation: ToolOperation
  readonly sandboxPosture?: SandboxPosture
  readonly isOpenWorldMcp?: boolean
  readonly isReadOnlyMcp?: boolean
  readonly isOutboundBash?: boolean
  readonly memoryEnforcement?: string
  readonly currentTurnId?: string
}

type ObserveTaintAfterToolInput = {
  readonly taint: ScopedTaintState
  readonly toolName: string
  readonly operation?: ToolOperation
  readonly isSensitiveCredentialRead?: boolean
  readonly secretRedacted?: boolean
  readonly isOpenWorldMcp?: boolean
  readonly isInboundUntrustedBash?: boolean
  readonly isLocalReadBash?: boolean
  readonly untrustedOrigin?: string
  readonly turnId?: string
}

type DeclassifyOnHumanBoundaryOptions = {
  readonly declassifiedAtTx?: number
  readonly includeSecrets?: boolean
}

const SENSITIVITY_RANK = {
  none: 0,
  workspace_source: 1,
  sensitive_secret: 2
} as const satisfies Readonly<Record<SessionSensitivityTier, number>>

const WORKSPACE_READ_TOOLS = new Set([
  'Read',
  'Grep',
  'RunToolProgram',
  'RunCodeProgram',
  'ReadToolResult'
])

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

/**
 * Pure scoped cross-tool temporal taint gate for Lethal Trifecta enforcement.
 *
 * - Blocks `RememberMemory` `hard_guardrail` writes whenever untrusted external output has entered.
 * - Gates outbound/open-world exfiltration sinks when sensitive or same-turn workspace data
 *   combines with untrusted external ingestion.
 * - Never false-positive prompts on kernel network-contained Bash commands (Seatbelt/bwrap with
 *   `networkPolicy !== 'unrestricted'`), since egress is already enforced by the OS sandbox/proxy.
 * - Never permanently locks out ordinary `workspace_source` reads across future user turns.
 */
function evaluateTaintSinkGate(
  input: EvaluateTaintSinkGateInput
): TaintSinkGateDecision | undefined {
  const {
    taint,
    toolName,
    operation,
    sandboxPosture,
    isOpenWorldMcp,
    isReadOnlyMcp,
    isOutboundBash,
    memoryEnforcement,
    currentTurnId
  } = input

  if (
    toolName === 'RememberMemory' &&
    memoryEnforcement === 'hard_guardrail' &&
    taint.untrustedExternalIngested
  ) {
    return {
      action: 'block',
      reason:
        'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
    }
  }

  if (!taint.untrustedExternalIngested || taint.sensitivityTier === 'none') {
    return undefined
  }

  if (
    taint.sensitivityTier === 'workspace_source' &&
    currentTurnId !== undefined &&
    taint.taintedTurnId !== undefined &&
    taint.taintedTurnId !== currentTurnId
  ) {
    return undefined
  }

  if (operation.kind === 'command' || toolName === 'Bash') {
    if (!isOutboundBash) return undefined
    if (isNetworkContained(sandboxPosture)) {
      return undefined
    }
    return {
      action: 'ask',
      reason:
        'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an outbound network shell command. Confirm carefully before allowing.'
    }
  }

  if (operation.kind === 'mcp' || toolName === 'CallMcpTool') {
    if (!isOpenWorldMcp) return undefined
    return {
      action: 'ask',
      reason: isReadOnlyMcp
        ? 'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an open-world MCP tool (which can exfiltrate data via URL or query parameters). Confirm carefully before allowing.'
        : 'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an external write MCP tool. Confirm carefully before allowing.'
    }
  }

  return undefined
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
    operation,
    isSensitiveCredentialRead,
    secretRedacted,
    isOpenWorldMcp,
    isInboundUntrustedBash,
    isLocalReadBash,
    untrustedOrigin,
    turnId
  } = input

  let candidateTier: SessionSensitivityTier = taint.sensitivityTier
  if (isSensitiveCredentialRead || secretRedacted || toolName === 'SearchMemory') {
    candidateTier = maxSensitivityTier(candidateTier, 'sensitive_secret')
  } else if (
    WORKSPACE_READ_TOOLS.has(toolName) ||
    operation?.kind === 'file-read' ||
    (toolName === 'CallMcpTool' && isOpenWorldMcp === false) ||
    (toolName === 'Bash' && isLocalReadBash === true)
  ) {
    candidateTier = maxSensitivityTier(candidateTier, 'workspace_source')
  }

  const newlyUntrusted = Boolean(isOpenWorldMcp || isInboundUntrustedBash)
  const nextUntrusted = taint.untrustedExternalIngested || newlyUntrusted
  const changed =
    candidateTier !== taint.sensitivityTier || nextUntrusted !== taint.untrustedExternalIngested

  const nextTaintedTurnId = changed ? (turnId ?? taint.taintedTurnId) : taint.taintedTurnId
  const nextUntrustedOrigin = newlyUntrusted
    ? (untrustedOrigin ?? taint.untrustedOrigin)
    : taint.untrustedOrigin

  const next: MutableScopedTaintState = {
    sensitivityTier: candidateTier,
    untrustedExternalIngested: nextUntrusted
  }
  if (nextTaintedTurnId !== undefined) next.taintedTurnId = nextTaintedTurnId
  if (nextUntrustedOrigin !== undefined) next.untrustedOrigin = nextUntrustedOrigin
  if (taint.declassifiedAtTx !== undefined) next.declassifiedAtTx = taint.declassifiedAtTx
  return next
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
  const next: MutableScopedTaintState = {
    sensitivityTier: preserveSecrets ? 'sensitive_secret' : 'none',
    untrustedExternalIngested: false
  }
  if (declassifiedAtTx !== undefined) next.declassifiedAtTx = declassifiedAtTx
  return next
}

export {
  createInitialScopedTaintState,
  declassifyOnHumanBoundary,
  evaluateTaintSinkGate,
  maxSensitivityTier,
  observeTaintAfterTool,
  type DeclassifyOnHumanBoundaryOptions,
  type EvaluateTaintSinkGateInput,
  type ObserveTaintAfterToolInput,
  type ScopedTaintState,
  type TaintSinkGateDecision
}
