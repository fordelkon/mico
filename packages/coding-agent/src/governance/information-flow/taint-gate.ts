import { WORKSPACE_READ_TOOLS } from '@mico/protocol'
import type { SessionSensitivityTier } from '../ports/session-taint'
import type { SandboxPosture } from '../sandbox/sandbox-posture'
import {
  type ClassifyIfcSinkInput,
  evaluateIfcSinkPolicy,
  isBashCall,
  isPrivateLocalRead
} from './ifc-sink-policy'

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

/** Project scoped sensitivity into the shared sink policy before adapting the session hook. */
function evaluateTaintSinkGate(
  input: EvaluateTaintSinkGateInput
): TaintSinkGateDecision | undefined {
  const { taint, currentTurnId } = input
  const priorWorkspaceRead =
    taint.sensitivityTier === 'workspace_source' &&
    currentTurnId !== undefined &&
    taint.taintedTurnId !== undefined &&
    taint.taintedTurnId !== currentTurnId

  const decision = evaluateIfcSinkPolicy({
    ...input,
    taint: {
      privateDataRead: taint.sensitivityTier !== 'none' && !priorWorkspaceRead,
      untrustedExternalIngested: taint.untrustedExternalIngested
    }
  })
  if (decision.decision === 'allow') return undefined
  if (decision.decision === 'block') {
    return {
      action: 'block',
      reason:
        'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
    }
  }

  // A session observes inbound shell output after execution. Replay additionally reviews
  // inbound requests before dispatch because their query arguments may carry private data.
  if (isBashCall(input)) {
    if (decision.sinkClass === 'external_readonly_sink') return undefined
    return {
      action: 'ask',
      reason:
        'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an outbound network shell command. Confirm carefully before allowing.'
    }
  }

  return {
    action: 'ask',
    reason:
      decision.sinkClass === 'external_readonly_sink'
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
