import * as z from 'zod'

type ReconcileToolOutcome = 'completed' | 'failed' | 'not_executed'

type ReconcileToolExecutionInput = {
  sessionId: string
  runId: string
  stepIndex: number
  toolCallId: string
  outcome: ReconcileToolOutcome
  output?: string
  note?: string
  actor?: string
}

type ReconciledToolExecution = {
  runId: string
  stepIndex: number
  toolCallId: string
  toolName: string
  state: 'reconciled_completed' | 'reconciled_failed' | 'reconciled_not_executed'
  isError: boolean
  outputBlobDigest: string | null
  artifactHandle: string | null
  reconcileNote: string | null
  reconciledAt: number
  reconciledBy: string
}

type ToolLedgerRow = {
  step_index: number
  tool_call_id: string
  call_ordinal: number
  tool_name: string
  state:
    | 'accepted'
    | 'started'
    | 'settled'
    | 'unknown_pending_reconcile'
    | 'reconciled_completed'
    | 'reconciled_failed'
    | 'reconciled_not_executed'
  is_error: number | null
  result_blob_digest: string | null
  result_handle: string | null
  trace_meta_json: string | null
  reconciliation_evidence_json: string | null
  payload_digest: string | null
  started_seq: number | null
  started_at: number | null
}

/**
 * Normalized per-step provider usage. Every field is optional because providers
 * report what their protocol exposes; absent fields stay absent instead of
 * becoming zero.
 */
const ModelStepUsageSchema = z.object({
  cachedInputTokens: z.number().finite().nonnegative().optional(),
  cacheWriteTokens: z.number().finite().nonnegative().optional(),
  inputTokens: z.number().finite().nonnegative().optional(),
  outputTokens: z.number().finite().nonnegative().optional(),
  reasoningTokens: z.number().finite().nonnegative().optional(),
  totalTokens: z.number().finite().nonnegative().optional()
})

const ReconciliationEvidenceSchema = z.object({
  note: z.string().nullable().optional(),
  actor: z.string().optional(),
  outcome: z.enum(['completed', 'failed', 'not_executed']).optional()
})

function parseReconcileNote(evidenceJson: string | null): string | null {
  if (!evidenceJson) return null
  const parsed = ReconciliationEvidenceSchema.safeParse(JSON.parse(evidenceJson))
  return parsed.success ? (parsed.data.note ?? null) : null
}

export type { ReconciledToolExecution, ReconcileToolExecutionInput, ToolLedgerRow }
export { ModelStepUsageSchema, parseReconcileNote }
