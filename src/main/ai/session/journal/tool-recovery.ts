import type { CasBlobStore } from '@main/data/sessions/cas-blobs'
import type { SessionDatabase } from '@main/data/sessions/database'
import { redactSecrets } from '@mico/coding-agent'
import type { ToolRecoveryRequest, ToolRecoveryState } from '@shared/ipc/schemas/tool-recovery'
import { readVerifiedBlob } from '../persistence/integrity'
import type { ReconciledToolExecution, ReconcileToolExecutionInput } from './tool-journal-types'

type ToolRecoveryReconciler = {
  reconcileToolExecution: (input: ReconcileToolExecutionInput) => ReconciledToolExecution
}

type PendingTool = Omit<
  NonNullable<ToolRecoveryState['next']>,
  'argumentsPreview' | 'truncated'
> & {
  digest: string | null
}

/** Review one terminated call at a time, including older stopped turns that have no retry UI. */
function manageToolRecovery(
  database: SessionDatabase,
  blobs: CasBlobStore,
  store: ToolRecoveryReconciler,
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
    const preview = digest ? redactSecrets(readVerifiedBlob(blobs, digest)).text : ''
    return {
      next: {
        ...details,
        argumentsPreview: preview.slice(0, 4096),
        truncated: preview.length > 4096
      }
    }
  })
}

export type { ToolRecoveryReconciler }
export { manageToolRecovery }
