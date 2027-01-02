import * as z from 'zod'
import type { SessionRuntimeState } from '../session/runtime'
import {
  declassifyOnHumanBoundary,
  evaluateTaintSinkGate,
  maxSensitivityTier,
  observeTaintAfterTool,
  type ScopedTaintState
} from '../../governance/information-flow/taint-policy'
import type { SandboxPosture } from '../../governance/sandbox-posture'
import { analyzeShellCommand } from '../../governance/shell/analyzed-command'
import { REDACTED_SECRET_PLACEHOLDER } from '../../governance/security/secret-redactor'
import type { McpTool } from '../../ports/mcp'
import type {
  SessionSensitivityTier,
  StoredSessionTaint,
  StoredSessionTaintUpdate
} from '../../ports/session-store'
import { isSensitiveCredentialPath } from '../../governance/path-policy'
import type {
  AfterToolCallContext,
  BeforeToolCallContext,
  BeforeToolCallDecision
} from '../../ports/tool-contract'

const McpCallTargetSchema = z.object({ serverId: z.string(), tool: z.string() })
const BashCommandInputSchema = z.object({ command: z.string() })
const RememberMemoryEnforcementSchema = z.object({ enforcement: z.string().optional() })
const FilePathInputSchema = z.object({
  file_path: z.string().optional(),
  path: z.string().optional()
})

type SessionTaintSyncMeta = Partial<
  Pick<ScopedTaintState, 'sensitivityTier' | 'taintedTurnId' | 'untrustedOrigin'>
>

type SessionTaintSync = (
  nextPrivate: boolean,
  nextUntrusted: boolean,
  meta?: SessionTaintSyncMeta
) => void

function lookupMcpTarget(
  index: ReadonlyMap<string, McpTool>,
  input: BeforeToolCallContext['input']
): McpTool | undefined {
  const parsed = McpCallTargetSchema.safeParse(input)
  if (!parsed.success) return undefined
  return index.get(`${parsed.data.serverId}:${parsed.data.tool}`)
}

function resolveNormalizedTier(
  tier: SessionSensitivityTier | undefined,
  privateDataRead: boolean
): SessionSensitivityTier {
  if (tier !== undefined && tier !== 'none') return tier
  return privateDataRead ? 'workspace_source' : 'none'
}

function toScopedTaintState(sessionState: SessionRuntimeState): ScopedTaintState {
  const {
    sensitivityTier,
    untrustedExternalIngested,
    taintedTurnId,
    untrustedOrigin,
    declassifiedAtTx
  } = sessionState
  return {
    sensitivityTier,
    untrustedExternalIngested,
    taintedTurnId,
    untrustedOrigin,
    declassifiedAtTx
  }
}

function applyScopedTaintState(sessionState: SessionRuntimeState, next: ScopedTaintState): void {
  sessionState.sensitivityTier = next.sensitivityTier
  sessionState.untrustedExternalIngested = next.untrustedExternalIngested
  sessionState.taintedTurnId = next.taintedTurnId
  sessionState.untrustedOrigin = next.untrustedOrigin
  if (next.declassifiedAtTx !== undefined) {
    sessionState.declassifiedAtTx = next.declassifiedAtTx
  }
}

function hydrateSessionTaint(
  sessionState: SessionRuntimeState,
  readSessionTaint: (() => StoredSessionTaint | null) | undefined
): void {
  if (sessionState.taintHydrated || !readSessionTaint) return
  try {
    const persistedTaint = readSessionTaint()
    if (persistedTaint) {
      const current = toScopedTaintState(sessionState)
      const persistedTier = resolveNormalizedTier(
        persistedTaint.sensitivityTier,
        persistedTaint.privateDataRead
      )
      applyScopedTaintState(sessionState, {
        sensitivityTier: maxSensitivityTier(current.sensitivityTier, persistedTier),
        untrustedExternalIngested:
          current.untrustedExternalIngested || persistedTaint.untrustedExternalIngested,
        taintedTurnId: persistedTaint.taintedTurnId || current.taintedTurnId,
        untrustedOrigin: current.untrustedOrigin,
        declassifiedAtTx: persistedTaint.declassifiedAtTx ?? current.declassifiedAtTx
      })
    }
  } catch {
    // Best-effort hydration; session starts fail-safe from runtime state.
  }
  sessionState.taintHydrated = true
}

/**
 * Clears transient `workspace_source` / prior-turn untrusted flags at an explicit
 * new human turn boundary while keeping unreviewed `sensitive_secret` reads guarded.
 */
function declassifyTurnBoundaryTaint(
  sessionState: SessionRuntimeState,
  currentTurnId: string | undefined
): void {
  if (currentTurnId === undefined) return
  if (sessionState.taintedTurnId === undefined || sessionState.taintedTurnId === currentTurnId) {
    return
  }
  const declassified = declassifyOnHumanBoundary(toScopedTaintState(sessionState))
  applyScopedTaintState(sessionState, declassified)
}

function createSessionTaintSync(
  sessionState: SessionRuntimeState,
  recordSessionTaint: ((update: StoredSessionTaintUpdate) => void) | undefined
): SessionTaintSync {
  return (nextPrivate: boolean, nextUntrusted: boolean, meta?: SessionTaintSyncMeta): void => {
    const prevUntrusted = sessionState.untrustedExternalIngested
    const prevTier = sessionState.sensitivityTier
    const current = toScopedTaintState(sessionState)

    const nextTier = maxSensitivityTier(
      current.sensitivityTier,
      resolveNormalizedTier(meta?.sensitivityTier, nextPrivate)
    )
    const nextUntrustedState = current.untrustedExternalIngested || nextUntrusted
    const escalated = (!prevUntrusted && nextUntrustedState) || nextTier !== prevTier

    applyScopedTaintState(sessionState, {
      sensitivityTier: nextTier,
      untrustedExternalIngested: nextUntrustedState,
      taintedTurnId: escalated && meta?.taintedTurnId ? meta.taintedTurnId : current.taintedTurnId,
      untrustedOrigin:
        nextUntrusted && meta?.untrustedOrigin ? meta.untrustedOrigin : current.untrustedOrigin,
      declassifiedAtTx: current.declassifiedAtTx
    })

    if (recordSessionTaint && escalated) {
      try {
        const { privateDataRead, untrustedExternalIngested, sensitivityTier, taintedTurnId } =
          sessionState
        recordSessionTaint({
          privateDataRead,
          untrustedExternalIngested,
          sensitivityTier,
          ...(taintedTurnId !== undefined && { taintedTurnId })
        })
      } catch {
        // Best-effort durable taint persistence never disrupts completed tool reads.
      }
    }
  }
}

interface TaintBeforeToolCallInput {
  readonly sessionState: SessionRuntimeState
  readonly mcpToolIndex: ReadonlyMap<string, McpTool>
  readonly sandboxPosture?: SandboxPosture
  readonly currentTurnId?: string
}

function evaluateTaintBeforeToolCall(
  context: BeforeToolCallContext,
  { sessionState, mcpToolIndex, sandboxPosture, currentTurnId }: TaintBeforeToolCallInput
): BeforeToolCallDecision | undefined {
  const { toolName, input } = context
  const facts = { taint: toScopedTaintState(sessionState), toolName, sandboxPosture, currentTurnId }
  switch (toolName) {
    case 'RememberMemory':
      return evaluateTaintSinkGate({
        ...facts,
        memoryEnforcement: RememberMemoryEnforcementSchema.safeParse(input).data?.enforcement
      })
    case 'CallMcpTool': {
      const annotations = lookupMcpTarget(mcpToolIndex, input)?.annotations
      return evaluateTaintSinkGate({
        ...facts,
        isOpenWorldMcp: annotations?.openWorldHint !== false,
        isReadOnlyMcp: annotations?.readOnlyHint === true
      })
    }
    case 'Bash': {
      const parsed = BashCommandInputSchema.safeParse(input)
      if (!parsed.success) return undefined
      return evaluateTaintSinkGate({ ...facts, command: parsed.data.command })
    }
    default:
      return undefined
  }
}

interface TaintAfterToolCallInput {
  readonly sessionState: SessionRuntimeState
  readonly mcpToolIndex: ReadonlyMap<string, McpTool>
  readonly syncSessionTaint: SessionTaintSync
  readonly turnId?: string
}

function observeTaintAfterToolCall(
  context: AfterToolCallContext,
  { sessionState, mcpToolIndex, syncSessionTaint, turnId }: TaintAfterToolCallInput
): void {
  if (context.isError) return
  const { toolName, input, output } = context
  // Outer RunCode never unconditionally latches privateDataRead; inner tools
  // executed through innerRegistry + taint-policy.ts record exact taint.
  if (toolName === 'RunCode') return
  const currentTaint = toScopedTaintState(sessionState)
  const secretRedacted = output.includes(REDACTED_SECRET_PLACEHOLDER)

  let isSensitiveCredentialRead = false
  if (toolName === 'Read' || toolName === 'Grep') {
    const parsed = FilePathInputSchema.safeParse(input)
    const targetPath = parsed.success ? (parsed.data.file_path ?? parsed.data.path) : undefined
    if (targetPath && isSensitiveCredentialPath(targetPath)) {
      isSensitiveCredentialRead = true
    }
  }

  let isOpenWorldMcp: boolean | undefined
  let untrustedOrigin: string | undefined
  if (toolName === 'CallMcpTool') {
    const targetTool = lookupMcpTarget(mcpToolIndex, input)
    isOpenWorldMcp = targetTool?.annotations?.openWorldHint !== false
    if (isOpenWorldMcp) {
      untrustedOrigin = targetTool ? `mcp:${targetTool.serverName}:${targetTool.name}` : 'mcp'
    }
  }

  const bash = toolName === 'Bash' ? BashCommandInputSchema.safeParse(input).data : undefined
  const analyzed = bash && analyzeShellCommand(bash.command)
  const next = observeTaintAfterTool({
    taint: currentTaint,
    toolName,
    isSensitiveCredentialRead,
    secretRedacted,
    isOpenWorldMcp,
    bashNetworkDirection: analyzed?.networkDirection,
    // A successful Bash call is sensitive unless it provably reads no local data.
    isLocalReadBash: toolName === 'Bash' && !analyzed?.isZeroLocalRead,
    untrustedOrigin,
    turnId
  })

  if (
    next.sensitivityTier !== currentTaint.sensitivityTier ||
    next.untrustedExternalIngested !== currentTaint.untrustedExternalIngested
  ) {
    syncSessionTaint(next.sensitivityTier !== 'none', next.untrustedExternalIngested, {
      sensitivityTier: next.sensitivityTier,
      taintedTurnId: next.taintedTurnId,
      untrustedOrigin: next.untrustedOrigin
    })
  }
}

export {
  BashCommandInputSchema,
  createSessionTaintSync,
  declassifyTurnBoundaryTaint,
  evaluateTaintBeforeToolCall,
  hydrateSessionTaint,
  lookupMcpTarget,
  observeTaintAfterToolCall
}
export type { SessionTaintSync }
