import { randomUUID } from 'node:crypto'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { toProviderReplayContext } from '@mico/coding-agent/primitives'
import type {
  BeginCompactionInput,
  BeginTurnInput,
  CompactionHandle,
  KernelSessionEntry,
  KernelSessionStore,
  PolicyGate,
  SessionSnapshot,
  TurnHandle
} from '@mico/coding-agent'
import type { ChatMessage, ExecutionProfileSnapshot, ToolPermissionData } from '@mico/protocol'
import type { ToolApprovals } from './approvals'
import type { SqliteSessionStore } from './sqlite-session-store'

interface SqliteKernelSessionStoreOptions {
  readonly store: SqliteSessionStore
  readonly sessionId: string
  readonly profile: ExecutionProfileSnapshot
}

function toChatUserMessage(message: ChatProviderMessage): ChatMessage {
  const textParts =
    message.role === 'user'
      ? message.parts
          .filter((part) => part.type === 'text')
          .map((part) => ({ type: 'text' as const, text: part.text }))
      : []
  return {
    role: 'user',
    parts: textParts.length > 0 ? textParts : [{ type: 'text', text: '' }]
  }
}

function toChatAssistantMessage(text: string): ChatMessage {
  return {
    role: 'assistant',
    parts: [{ type: 'text', text }]
  }
}

/**
 * Adapts Desktop's durable `SqliteSessionStore` to the minimal 7-method
 * `@mico/coding-agent` `KernelSessionStore` port (ADR-002 WAL replay +
 * fenced compaction leases without leaking desktop SQLite repositories into the kernel).
 */
function createSqliteKernelSessionStore(
  options: SqliteKernelSessionStoreOptions
): KernelSessionStore {
  const { store, sessionId, profile } = options

  return {
    id: sessionId,
    loadSnapshot(): SessionSnapshot {
      const persisted = store.loadSession(sessionId)
      const messages: ChatProviderMessage[] = persisted.messages.map((message) =>
        toProviderReplayContext(message)
      )
      const branches = store.listBranches(sessionId)
      return {
        messages,
        leafId: branches[0]?.headNodeId ?? null
      }
    },
    append(_entry: KernelSessionEntry): void {
      // Turn messages and compactions are persisted durably through `beginTurn` and `beginCompaction`.
    },
    setLeaf(entryId: string | null): void {
      if (entryId) {
        store.switchBranch(sessionId, entryId)
      }
    },
    beginTurn(input: BeginTurnInput): TurnHandle {
      const requestId = randomUUID()
      const handle = store.beginTurn({
        sessionId,
        requestId,
        userMessage: toChatUserMessage(input.userMessage),
        profile
      })

      return {
        turnId: handle.runId,
        journal: {
          recordModelStep: (step) => handle.recordModelStep(step),
          recordToolExecutionStarted: (execution) => handle.recordToolExecutionStarted(execution),
          recordToolExecutionSettled: (execution) => handle.recordToolExecutionSettled(execution)
        },
        commit(result): void {
          handle.complete(toChatAssistantMessage(result.text))
        },
        abort(partial): void {
          const text = partial?.text
          handle.cancel(text ? toChatAssistantMessage(text) : undefined)
        },
        fail(error): void {
          handle.fail({ code: 'provider_error', message: error.message })
        }
      }
    },
    beginCompaction(_input: BeginCompactionInput): CompactionHandle {
      const compactionId = randomUUID()
      store.beginCompaction(sessionId)
      const source = store.getCompactionSource(sessionId)
      let settled = false

      return {
        compactionId,
        accept(entry): void {
          if (settled) return
          settled = true
          try {
            if (source) {
              store.acceptContextCheckpoint({
                sessionId,
                summary: entry.summary,
                coverage: { throughSequence: source.throughSequence },
                sourceDigest: source.sourceDigest,
                trigger: entry.trigger
              })
            }
          } finally {
            store.endCompaction(sessionId)
          }
        },
        cancel(): void {
          if (settled) return
          settled = true
          store.endCompaction(sessionId)
        }
      }
    },
    hasUnsettledToolOutcomes(): boolean {
      return store.hasUnsettledToolOutcomes(sessionId)
    }
  }
}

interface DesktopPolicyGateOptions {
  readonly approvals: ToolApprovals
  readonly ownerId: string
  readonly requestId: () => string
  readonly emitPermission: (data: ToolPermissionData) => void
  /** Fail-closed guard for unattended / scheduled sessions. */
  readonly isUnattended?: (sessionId: string) => boolean
}

/**
 * Adapts Desktop's window-owned `ToolApprovals` authority to the kernel `PolicyGate`
 * contract (ADR-006). Read-only operations pass immediately; side effects require
 * interactive owner approval and fail closed for unattended sessions.
 */
function createDesktopPolicyGate(options: DesktopPolicyGateOptions): PolicyGate {
  return {
    async authorize(request, context) {
      if (
        (request.operation.kind === 'read-only' || request.operation.kind === 'file-read') &&
        request.pluginAskReason === undefined
      ) {
        return { decision: 'allow' }
      }
      if (options.ownerId === 'scheduler' || options.isUnattended?.(request.sessionId)) {
        return {
          decision: 'deny',
          reason: 'Unattended sessions cannot perform side-effecting tool operations.'
        }
      }
      const resumeTimer = context.pauseTimer?.(`approval:${request.toolCallId}`)
      try {
        const outcome = await options.approvals.requestOutcome(
          {
            ownerId: options.ownerId,
            sessionId: request.sessionId,
            requestId: options.requestId(),
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            input: request.input,
            cwd: request.cwd ?? '',
            reason:
              request.pluginAskReason ??
              `Allow "${request.toolName}" (${request.operation.kind}) in workspace?`,
            mcp: request.operation.kind === 'mcp' ? request.operation.server : undefined
          },
          context.signal,
          options.emitPermission
        )
        if (outcome === true) return { decision: 'allow' }
        if (outcome === false) {
          return {
            decision: 'deny',
            reason: `Approval denied for "${request.toolName}".`
          }
        }
        if (outcome.approved) return { decision: 'allow' }
        return {
          decision: 'deny',
          reason: outcome.feedback ?? `Approval denied for "${request.toolName}".`
        }
      } finally {
        resumeTimer?.()
      }
    }
  }
}

export {
  createDesktopPolicyGate,
  createSqliteKernelSessionStore,
  type DesktopPolicyGateOptions,
  type SqliteKernelSessionStoreOptions
}
