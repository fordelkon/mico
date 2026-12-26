import * as z from 'zod'
import type { SessionTurnState } from '../session-runtime'
import { extractBashNetworkDirection, isZeroLocalReadBashCommand } from '../../governance/shell'
import type { McpTool } from '../../tools/mcp-tools'
import type {
  AfterToolCallContext,
  BeforeToolCallContext,
  BeforeToolCallDecision
} from '../../tools/registry'
import type { WorkspaceToolOptions } from '../workspace-tools'
import type { StoredSessionTaint, StoredSessionTaintUpdate } from '../../ports'

const McpCallTargetSchema = z.object({ serverId: z.string(), tool: z.string() })
const BashCommandInputSchema = z.object({ command: z.string() })
const RememberMemoryEnforcementSchema = z.object({ enforcement: z.string().optional() })

type SessionTaintSync = (nextPrivate: boolean, nextUntrusted: boolean) => void

function lookupMcpTarget(
  index: ReadonlyMap<string, McpTool>,
  input: BeforeToolCallContext['input']
): McpTool | undefined {
  const parsed = McpCallTargetSchema.safeParse(input)
  if (!parsed.success) return undefined
  return index.get(`${parsed.data.serverId}:${parsed.data.tool}`)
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
    }
  } catch {
    // Best-effort hydration; session starts fail-safe from runtime state.
  }
  sessionState.taintHydrated = true
}

function createSessionTaintSync(
  sessionState: SessionTurnState | undefined,
  recordSessionTaint: ((update: StoredSessionTaintUpdate) => void) | undefined
): SessionTaintSync {
  return (nextPrivate: boolean, nextUntrusted: boolean): void => {
    if (!sessionState) return
    const prevPrivate = sessionState.privateDataRead
    const prevUntrusted = sessionState.untrustedExternalIngested
    if (nextPrivate) sessionState.privateDataRead = true
    if (nextUntrusted) sessionState.untrustedExternalIngested = true
    if (
      recordSessionTaint &&
      ((!prevPrivate && sessionState.privateDataRead) ||
        (!prevUntrusted && sessionState.untrustedExternalIngested))
    ) {
      try {
        recordSessionTaint({
          privateDataRead: sessionState.privateDataRead,
          untrustedExternalIngested: sessionState.untrustedExternalIngested
        })
      } catch {
        // Best-effort durable taint persistence never disrupts completed tool reads.
      }
    }
  }
}

interface TaintBeforeToolCallInput {
  readonly sessionState: SessionTurnState | undefined
  readonly mcpToolIndex: ReadonlyMap<string, McpTool>
}

function evaluateTaintBeforeToolCall(
  context: BeforeToolCallContext,
  { sessionState, mcpToolIndex }: TaintBeforeToolCallInput
): BeforeToolCallDecision | undefined {
  // Same-turn anti-poisoning guard: dynamically block `hard_guardrail` writes as soon as
  // untrusted external output enters the session, even within the very same turn.
  if (context.toolName === 'RememberMemory' && sessionState?.untrustedExternalIngested) {
    const parsed = RememberMemoryEnforcementSchema.safeParse(context.input)
    if (parsed.success && parsed.data.enforcement === 'hard_guardrail') {
      return {
        action: 'block',
        reason:
          'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
      }
    }
  }
  // Lethal Trifecta guardrail: private data read + untrusted open-world ingestion + external channel.
  // Open-world read-only MCP tools (e.g. `web_fetch(url=...)`, `search(query=...)`) can still
  // exfiltrate secrets via URL paths, query parameters, or headers, so gate every open-world MCP call.
  if (sessionState?.privateDataRead && sessionState.untrustedExternalIngested) {
    if (context.toolName === 'CallMcpTool') {
      const targetTool = lookupMcpTarget(mcpToolIndex, context.input)
      const isReadOnly = targetTool?.annotations?.readOnlyHint === true
      const isOpenWorld = targetTool?.annotations?.openWorldHint !== false
      if (isOpenWorld) {
        return {
          action: 'ask',
          reason: isReadOnly
            ? 'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an open-world MCP tool (which can exfiltrate data via URL or query parameters). Confirm carefully before allowing.'
            : 'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an external write MCP tool. Confirm carefully before allowing.'
        }
      }
    } else if (context.toolName === 'Bash') {
      const parsed = BashCommandInputSchema.safeParse(context.input)
      if (parsed.success) {
        const direction = extractBashNetworkDirection(parsed.data.command)
        if (direction === 'outbound' || direction === 'both') {
          return {
            action: 'ask',
            reason:
              'Lethal Trifecta guard: this session read private data and ingested untrusted external output before requesting an outbound network shell command. Confirm carefully before allowing.'
          }
        }
      }
    }
  }
  return undefined
}

interface TaintAfterToolCallInput {
  readonly sessionState: SessionTurnState | undefined
  readonly mcpToolIndex: ReadonlyMap<string, McpTool>
  readonly syncSessionTaint: SessionTaintSync
}

function observeTaintAfterToolCall(
  context: AfterToolCallContext,
  { sessionState, mcpToolIndex, syncSessionTaint }: TaintAfterToolCallInput
): void {
  if (!sessionState || context.isError) return
  const { toolName, input } = context
  if (
    toolName === 'Read' ||
    toolName === 'SearchMemory' ||
    toolName === 'Grep' ||
    toolName === 'RunToolProgram' ||
    toolName === 'RunCodeProgram' ||
    toolName === 'ReadToolResult'
  ) {
    syncSessionTaint(true, false)
  } else if (toolName === 'CallMcpTool') {
    const targetTool = lookupMcpTarget(mcpToolIndex, input)
    if (targetTool?.annotations?.openWorldHint !== false) {
      syncSessionTaint(false, true)
    } else {
      syncSessionTaint(true, false)
    }
  } else if (toolName === 'Bash') {
    const parsed = BashCommandInputSchema.safeParse(input)
    if (parsed.success) {
      const direction = extractBashNetworkDirection(parsed.data.command)
      const ingestedExternal = direction === 'inbound' || direction === 'both'
      // Conservatively latch Leg 1 (`privateDataRead`) on every successful Bash command
      // unless provably free of local filesystem/environment reads, so `cat .env`,
      // `sqlite3`, `git show`, etc. cannot evade the Lethal Trifecta guard.
      const readLocal = !isZeroLocalReadBashCommand(parsed.data.command)
      if (readLocal || ingestedExternal) {
        syncSessionTaint(readLocal, ingestedExternal)
      }
    } else {
      syncSessionTaint(true, false)
    }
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
  if (workspaceToolOptions.codeMode?.enabled) {
    const originalGetInitialTaint = workspaceToolOptions.codeMode.getInitialTaint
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
  evaluateTaintBeforeToolCall,
  hydrateSessionTaint,
  lookupMcpTarget,
  observeTaintAfterToolCall
}
export type { SessionTaintSync }
