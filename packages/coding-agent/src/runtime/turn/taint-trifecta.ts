import * as z from 'zod'
import type { SessionTurnState } from '../session-runtime'
import {
  declassifyOnHumanBoundary,
  evaluateTaintSinkGate,
  maxSensitivityTier,
  observeTaintAfterTool,
  type ScopedTaintState
} from '../../governance/policy'
import { REDACTED_SECRET_PLACEHOLDER, type SandboxPosture } from '../../governance/sandbox'
import { analyzeShellCommand } from '../../governance/shell'
import type {
  SessionSensitivityTier,
  StoredSessionTaint,
  StoredSessionTaintUpdate
} from '../../ports'
import type { ToolOperation } from '../../ports/tool-contract'
import type { McpTool } from '../../tools/mcp-tools'
import type {
  AfterToolCallContext,
  BeforeToolCallContext,
  BeforeToolCallDecision
} from '../../tools/registry'
import { isSensitiveCredentialPath } from '../../workspace/fs/path-policy'
import type { WorkspaceToolOptions } from '../workspace-tools'

const McpCallTargetSchema = z.object({ serverId: z.string(), tool: z.string() })
const BashCommandInputSchema = z.object({ command: z.string() })
const RememberMemoryEnforcementSchema = z.object({ enforcement: z.string().optional() })
const FilePathInputSchema = z.object({
  file_path: z.string().optional(),
  path: z.string().optional()
})

type SessionTaintSyncMeta = {
  readonly sensitivityTier?: SessionSensitivityTier
  readonly taintedTurnId?: string
  readonly untrustedOrigin?: string
}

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

type MutableScopedTaintState = {
  sensitivityTier: SessionSensitivityTier
  untrustedExternalIngested: boolean
  taintedTurnId?: string
  untrustedOrigin?: string
  declassifiedAtTx?: number
}

type MutableSessionTaintUpdate = {
  privateDataRead: boolean
  untrustedExternalIngested: boolean
  sensitivityTier: SessionSensitivityTier
  taintedTurnId?: string
}

function toScopedTaintState(sessionState: SessionTurnState): ScopedTaintState {
  const effectiveTier: SessionSensitivityTier =
    sessionState.sensitivityTier !== 'none'
      ? sessionState.sensitivityTier
      : sessionState.privateDataRead
        ? 'workspace_source'
        : 'none'
  const state: MutableScopedTaintState = {
    sensitivityTier: effectiveTier,
    untrustedExternalIngested: sessionState.untrustedExternalIngested
  }
  if (sessionState.taintedTurnId !== undefined) state.taintedTurnId = sessionState.taintedTurnId
  if (sessionState.untrustedOrigin !== undefined) {
    state.untrustedOrigin = sessionState.untrustedOrigin
  }
  if (sessionState.declassifiedAtTx !== undefined) {
    state.declassifiedAtTx = sessionState.declassifiedAtTx
  }
  return state
}

function applyScopedTaintState(sessionState: SessionTurnState, next: ScopedTaintState): void {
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
  sessionState: SessionTurnState | undefined,
  readSessionTaint: (() => StoredSessionTaint | null) | undefined
): void {
  if (!sessionState || sessionState.taintHydrated || !readSessionTaint) return
  try {
    const persistedTaint = readSessionTaint()
    if (persistedTaint) {
      if (persistedTaint.privateDataRead) sessionState.privateDataRead = true
      if (persistedTaint.untrustedExternalIngested) {
        sessionState.untrustedExternalIngested = true
      }
      if (persistedTaint.sensitivityTier !== undefined) {
        sessionState.sensitivityTier = maxSensitivityTier(
          sessionState.sensitivityTier,
          persistedTaint.sensitivityTier
        )
      } else if (persistedTaint.privateDataRead) {
        sessionState.sensitivityTier = maxSensitivityTier(
          sessionState.sensitivityTier,
          'workspace_source'
        )
      }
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
  sessionState: SessionTurnState | undefined,
  currentTurnId: string | undefined
): void {
  if (!sessionState || currentTurnId === undefined) return
  if (sessionState.taintedTurnId === undefined || sessionState.taintedTurnId === currentTurnId) {
    return
  }
  const declassified = declassifyOnHumanBoundary(toScopedTaintState(sessionState))
  applyScopedTaintState(sessionState, declassified)
}

function createSessionTaintSync(
  sessionState: SessionTurnState | undefined,
  recordSessionTaint: ((update: StoredSessionTaintUpdate) => void) | undefined
): SessionTaintSync {
  return (nextPrivate: boolean, nextUntrusted: boolean, meta?: SessionTaintSyncMeta): void => {
    if (!sessionState) return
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
        const update: MutableSessionTaintUpdate = {
          privateDataRead: sessionState.privateDataRead,
          untrustedExternalIngested: sessionState.untrustedExternalIngested,
          sensitivityTier: sessionState.sensitivityTier
        }
        if (sessionState.taintedTurnId !== undefined) {
          update.taintedTurnId = sessionState.taintedTurnId
        }
        recordSessionTaint(update)
      } catch {
        // Best-effort durable taint persistence never disrupts completed tool reads.
      }
    }
  }
}

interface TaintBeforeToolCallInput {
  readonly sessionState: SessionTurnState | undefined
  readonly mcpToolIndex: ReadonlyMap<string, McpTool>
  readonly sandboxPosture?: SandboxPosture
  readonly currentTurnId?: string
}

function evaluateTaintBeforeToolCall(
  context: BeforeToolCallContext,
  { sessionState, mcpToolIndex, sandboxPosture, currentTurnId }: TaintBeforeToolCallInput
): BeforeToolCallDecision | undefined {
  if (!sessionState) return undefined
  const taint = toScopedTaintState(sessionState)

  if (context.toolName === 'RememberMemory') {
    const parsed = RememberMemoryEnforcementSchema.safeParse(context.input)
    return evaluateTaintSinkGate({
      taint,
      toolName: context.toolName,
      operation: { kind: 'memory-write', scope: 'project' },
      sandboxPosture,
      memoryEnforcement: parsed.success ? parsed.data.enforcement : undefined,
      currentTurnId
    })
  }

  if (context.toolName === 'CallMcpTool') {
    const targetTool = lookupMcpTarget(mcpToolIndex, context.input)
    const isReadOnlyMcp = targetTool?.annotations?.readOnlyHint === true
    const isOpenWorldMcp = targetTool?.annotations?.openWorldHint !== false
    const operation: ToolOperation = targetTool
      ? {
          kind: 'mcp',
          server: {
            serverId: targetTool.serverId,
            serverName: targetTool.serverName,
            target: targetTool.target
          }
        }
      : { kind: 'unknown' }
    return evaluateTaintSinkGate({
      taint,
      toolName: context.toolName,
      operation,
      sandboxPosture,
      isOpenWorldMcp,
      isReadOnlyMcp,
      currentTurnId
    })
  }

  if (context.toolName === 'Bash') {
    const parsed = BashCommandInputSchema.safeParse(context.input)
    if (!parsed.success) return undefined
    const analyzed = analyzeShellCommand(parsed.data.command)
    const isOutboundBash =
      analyzed.networkDirection === 'outbound' || analyzed.networkDirection === 'both'
    return evaluateTaintSinkGate({
      taint,
      toolName: context.toolName,
      operation: { kind: 'command', analyzed },
      sandboxPosture,
      isOutboundBash,
      currentTurnId
    })
  }

  return undefined
}

interface TaintAfterToolCallInput {
  readonly sessionState: SessionTurnState | undefined
  readonly mcpToolIndex: ReadonlyMap<string, McpTool>
  readonly syncSessionTaint: SessionTaintSync
  readonly turnId?: string
}

function observeTaintAfterToolCall(
  context: AfterToolCallContext,
  { sessionState, mcpToolIndex, syncSessionTaint, turnId }: TaintAfterToolCallInput
): void {
  if (!sessionState || context.isError) return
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

  let isInboundUntrustedBash = false
  let isLocalReadBash = false
  if (toolName === 'Bash') {
    const parsed = BashCommandInputSchema.safeParse(input)
    if (parsed.success) {
      const analyzed = analyzeShellCommand(parsed.data.command)
      isInboundUntrustedBash =
        analyzed.networkDirection === 'inbound' || analyzed.networkDirection === 'both'
      // Conservatively latch local read sensitivity on every successful Bash command
      // unless provably free of local filesystem/environment reads.
      isLocalReadBash = !analyzed.isZeroLocalRead
      if (isInboundUntrustedBash) {
        untrustedOrigin = 'bash:inbound'
      }
    } else {
      isLocalReadBash = true
    }
  }

  const next = observeTaintAfterTool({
    taint: currentTaint,
    toolName,
    isSensitiveCredentialRead,
    secretRedacted,
    isOpenWorldMcp,
    isInboundUntrustedBash,
    isLocalReadBash,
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

function applySessionTaintGetters(
  workspaceToolOptions: WorkspaceToolOptions,
  sessionState: SessionTurnState | undefined
): void {
  if (!sessionState) return
  const originalProgramInitialTaint = workspaceToolOptions.getProgramInitialTaint
  workspaceToolOptions.getProgramInitialTaint = () => {
    const inherited = originalProgramInitialTaint?.()
    return {
      privateDataRead: sessionState.privateDataRead || Boolean(inherited?.privateDataRead),
      untrustedExternalIngested:
        sessionState.untrustedExternalIngested || Boolean(inherited?.untrustedExternalIngested)
    }
  }
  const codeModeDisabled =
    workspaceToolOptions.codeMode?.loadout === 'off' ||
    workspaceToolOptions.codeMode?.enabled === false
  if (!codeModeDisabled) {
    const originalGetInitialTaint = workspaceToolOptions.codeMode?.getInitialTaint
    workspaceToolOptions.codeMode = {
      ...workspaceToolOptions.codeMode,
      getInitialTaint: () => {
        const inherited = originalGetInitialTaint?.()
        return {
          privateDataRead: sessionState.privateDataRead || Boolean(inherited?.privateDataRead),
          untrustedExternalIngested:
            sessionState.untrustedExternalIngested || Boolean(inherited?.untrustedExternalIngested)
        }
      }
    }
  }
}

export {
  applySessionTaintGetters,
  BashCommandInputSchema,
  createSessionTaintSync,
  declassifyTurnBoundaryTaint,
  evaluateTaintBeforeToolCall,
  hydrateSessionTaint,
  lookupMcpTarget,
  observeTaintAfterToolCall
}
export type { SessionTaintSync, SessionTaintSyncMeta }
