import * as z from 'zod'
import type { SessionRuntimeState } from '../session/runtime'
import {
  declassifyOnHumanBoundary,
  evaluateTaintSinkGate,
  maxSensitivityTier,
  observeTaintAfterTool,
  type ScopedTaintState
} from '../../governance/information-flow/taint-gate'
import type { SandboxPosture } from '../../governance/sandbox/sandbox-posture'
import { analyzeShellCommand } from '../../governance/shell/analyzed-command'
import { REDACTED_SECRET_PLACEHOLDER } from '../../governance/security/secret-redactor'
import type { McpTool } from '../../ports/mcp'
import type {
  SessionSensitivityTier,
  StoredSessionTaint,
  StoredSessionTaintUpdate
} from '../../governance/ports/session-taint'
import { isSensitiveCredentialPath } from '../../workspace/fs/path-policy'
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

function toScopedTaintState(sessionState: SessionRuntimeState): ScopedTaintState {
  const {
    sensitivityTier,
    privateDataRead,
    untrustedExternalIngested,
    taintedTurnId,
    untrustedOrigin,
    declassifiedAtTx
  } = sessionState
  return {
    sensitivityTier:
      sensitivityTier === 'none' && privateDataRead ? 'workspace_source' : sensitivityTier,
    untrustedExternalIngested,
    taintedTurnId,
    untrustedOrigin,
    declassifiedAtTx
  }
}

function applyScopedTaintState(sessionState: SessionRuntimeState, next: ScopedTaintState): void {
  sessionState.sensitivityTier = next.sensitivityTier
  sessionState.privateDataRead = next.sensitivityTier !== 'none'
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
      if (persistedTaint.privateDataRead) sessionState.privateDataRead = true
      if (persistedTaint.untrustedExternalIngested) {
        sessionState.untrustedExternalIngested = true
      }
      sessionState.sensitivityTier = maxSensitivityTier(
        sessionState.sensitivityTier,
        persistedTaint.sensitivityTier ??
          (persistedTaint.privateDataRead ? 'workspace_source' : 'none')
      )
      if (persistedTaint.taintedTurnId) {
        sessionState.taintedTurnId = persistedTaint.taintedTurnId
      }
      if (
        persistedTaint.declassifiedAtTx !== undefined &&
        persistedTaint.declassifiedAtTx !== null
      ) {
        sessionState.declassifiedAtTx = persistedTaint.declassifiedAtTx
      }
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
    const prevPrivate = sessionState.privateDataRead
    const prevUntrusted = sessionState.untrustedExternalIngested
    const prevTier = sessionState.sensitivityTier

    const candidateTier: SessionSensitivityTier =
      meta?.sensitivityTier ?? (nextPrivate ? 'workspace_source' : 'none')
    sessionState.sensitivityTier = maxSensitivityTier(sessionState.sensitivityTier, candidateTier)
    if (nextPrivate || sessionState.sensitivityTier !== 'none') {
      sessionState.privateDataRead = true
    }
    if (nextUntrusted) {
      sessionState.untrustedExternalIngested = true
    }

    const escalated =
      (!prevPrivate && sessionState.privateDataRead) ||
      (!prevUntrusted && sessionState.untrustedExternalIngested) ||
      sessionState.sensitivityTier !== prevTier

    if (escalated && meta?.taintedTurnId) {
      sessionState.taintedTurnId = meta.taintedTurnId
    }
    if (nextUntrusted && meta?.untrustedOrigin) {
      sessionState.untrustedOrigin = meta.untrustedOrigin
    }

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
  // executed through innerRegistry + ifc-sink-policy.ts record exact taint.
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
