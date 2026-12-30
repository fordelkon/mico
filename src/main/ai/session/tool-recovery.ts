import { redactSecrets } from '@mico/agent-runtime'
import { CasBlobStore } from '@main/data/cas-blob-store'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { ToolRecoveryRequest, ToolRecoveryState } from '@shared/ipc/schemas/tool-recovery'
import { readVerifiedBlob } from './journal/event-integrity'
import type { SqliteSessionStore } from './sqlite-session-store'

type PendingTool = Omit<
  NonNullable<ToolRecoveryState['next']>,
  'argumentsPreview' | 'truncated'
> & {
  digest: string | null
}

/** Review one terminated call at a time, including older stopped turns that have no retry UI. */
function manageToolRecovery(
  database: SessionDatabase,
  store: Pick<SqliteSessionStore, 'reconcileToolExecution'>,
  request: ToolRecoveryRequest
): ToolRecoveryState {
  return database.transaction(() => {
    const { sessionId } = request
    const readNext = (): PendingTool | undefined => {
      return database.connection
        .prepare<[string], PendingTool>(
          `SELECT run_id AS runId, step_index AS stepIndex, tool_call_id AS toolCallId,
           tool_name AS toolName, args_blob_digest AS digest, started_at AS startedAt,
           COUNT(*) OVER () AS remaining
         FROM tool_ledger WHERE session_id = ? AND state = 'unknown_pending_reconcile'
         ORDER BY started_seq DESC, run_id, step_index, call_ordinal LIMIT 1`
        )
        .get(sessionId)
    }
    let next = readNext()
    if (request.action === 'confirm') {
      if (
        !next ||
        next.runId !== request.runId ||
        next.stepIndex !== request.stepIndex ||
        next.toolCallId !== request.toolCallId
      ) {
        throw new Error('This tool outcome has changed. Reload the conversation to review it.')
      }
      store.reconcileToolExecution({
        sessionId,
        runId: next.runId,
        stepIndex: next.stepIndex,
        toolCallId: next.toolCallId,
        outcome: request.outcome,
        note: request.note,
        actor: 'user'
      })
      next = readNext()
    }
    if (!next) return { next: null }
    const { digest, ...details } = next
    const preview = digest
      ? redactSecrets(readVerifiedBlob(new CasBlobStore(database.connection), digest)).text
      : ''
    return {
      next: {
        ...details,
        argumentsPreview: preview.slice(0, 4096),
        truncated: preview.length > 4096
      }
    }
  })
}

export { manageToolRecovery }
