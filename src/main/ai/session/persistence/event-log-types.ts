import { canonicalJsonFromUnknown } from '@main/data/canonical-json'
import type { CasJsonValue } from '@main/data/sessions/cas-blobs'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { ProviderUserMessage } from '@mico/coding-agent'
import * as z from 'zod'

const ContextCheckpointSchema = z
  .object({
    trigger: z.enum(['manual', 'auto']),
    summary: z
      .string()
      .min(1)
      .max(100_000)
      .refine((value) => value.trim().length > 0),
    coverage: z.object({ throughSequence: z.number().int().positive() }),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict()
type ContextCheckpoint = z.infer<typeof ContextCheckpointSchema>

/**
 * Durable outcome record for one manual compaction attempt. A summary
 * rejection, a changed source or session profile, and a cancellation all land
 * here so a later process can explain why no checkpoint was accepted.
 */
const CompactionNoticeSchema = z
  .object({
    reason: z.enum(['rejected', 'source_changed', 'profile_changed', 'cancelled', 'failed']),
    message: z.string().min(1).max(2_000),
    coverage: z.object({ throughSequence: z.number().int().positive() }),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict()
type CompactionNotice = z.infer<typeof CompactionNoticeSchema>

type CheckpointEvents = {
  context_checkpoint_recorded: ContextCheckpoint
  compaction_notice_recorded: CompactionNotice
}

const ContextPayloadSchema = z.object({
  messages: z.array(
    z.object({
      role: z.literal('user'),
      parts: z.array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string() }),
          z.object({
            type: z.literal('reasoning'),
            text: z.string(),
            providerMetadata: z.record(z.string(), z.record(z.string(), z.json())).optional()
          })
        ])
      ),
      providerMetadata: z.record(z.string(), z.record(z.string(), z.json())).optional()
    })
  )
})

type ContextPayload = z.infer<typeof ContextPayloadSchema>

type SessionNodeKind =
  | keyof CheckpointEvents
  | 'run_started'
  | 'user_message_recorded'
  | 'turn_context_recorded'
  | 'model_request_started'
  | 'model_step_accepted'
  | 'continuation_injected'
  | 'tool_execution_started'
  | 'tool_execution_settled'
  | 'tool_execution_reconciled'
  | 'tool_trace_recorded'
  | 'tool_trace_summary_recorded'
  | 'assistant_output_snapshot'
  | 'assistant_output_finalized'
  | 'steering_received'
  | 'steering_applied'
  | 'run_completed'
  | 'run_failed'
  | 'run_cancelled'

type AppendedNodeRecord = {
  id: string
  sessionSequence: number
  txId: number
  branchId: string
  createdAt: number
}

type AppendNodeInput = {
  sessionId: string
  runId?: string | null
  turnId?: string | null
  kind: SessionNodeKind
  payloadDigest: string
  blobDigest?: string | null
  ownedBlobDigest?: string | null
  meta?: CasJsonValue
  actor?: string
  id?: string
  txId?: number
  createdAt?: number
}

type AuditRecordInput = {
  txId: number
  sessionId?: string | null
  branchId?: string | null
  runId?: string | null
  actor: string
  action: string
  targetKind?: string | null
  targetId?: string | null
  details?: CasJsonValue
  now?: number
}

/** Complete `runs` table row; runtime methods need its persistence identity and lifecycle state. */
type RunRow = {
  id: string
  session_id: string
  turn_id: string
  attempt: number
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  branch_id?: string
  request_id?: string
  provider_id?: string
  model_id?: string
  retry_source_run_id?: string | null
  lease_epoch?: number | null
  started_seq?: number | null
  terminal_seq?: number | null
  request_started_at?: number | null
  final_message_blob_digest?: string | null
  final_message_digest?: string | null
  final_message_kind?: 'finalized' | 'snapshot' | null
  failure_json?: string | null
}

type EventLogDependencies = {
  database: SessionDatabase
  createId: () => string
  now: () => number
}

type TurnTranscriptRow = {
  id: string
  ordinal: number
  user_message_blob_digest: string | null
  user_message_digest: string | null
}

type RunTranscriptRow = {
  id: string
  turn_id: string
  attempt: number
  status: RunRow['status']
  final_message_blob_digest: string | null
  final_message_digest: string | null
  final_message_kind: 'finalized' | 'snapshot' | null
}

type StoredToolTraceRow = {
  step_index: number | null
  session_sequence: number
  tool_name: string
  status: 'completed' | 'failed'
  trace_meta_json: string
  presentation_ref_json: string | null
  payload_digest: string
}

type StoredStepRow = {
  step_index: number
  session_sequence: number
  assistant_blob_digest: string
  input_tokens: number | null
  output_tokens: number | null
  reasoning_tokens: number | null
  cached_input_tokens: number | null
  cache_write_tokens: number | null
  total_tokens: number | null
  payload_digest: string
}

type AppliedSteeringRow = {
  session_id: string
  id: string
  request_id: string
  text: string
  applied_seq: number
  payload_digest: string
}

type TaskProgressLedgerRow = {
  step_index: number
  tool_call_id: string
  tool_name: string
  is_error: number | null
  result_blob_digest: string | null
  result_handle: string | null
  trace_meta_json: string | null
  payload_digest: string | null
  settled_seq: number
}

function serializeJson(value: CasJsonValue): string {
  return canonicalJsonFromUnknown(value)
}

function parseTurnContext(messages: ProviderUserMessage[]): ContextPayload {
  return ContextPayloadSchema.parse({ messages })
}

export type {
  AppendedNodeRecord,
  AppendNodeInput,
  AppliedSteeringRow,
  AuditRecordInput,
  CheckpointEvents,
  CompactionNotice,
  ContextCheckpoint,
  ContextPayload,
  EventLogDependencies,
  ProviderUserMessage,
  RunRow,
  RunTranscriptRow,
  SessionNodeKind,
  StoredStepRow,
  StoredToolTraceRow,
  TaskProgressLedgerRow,
  TurnTranscriptRow
}
export {
  CompactionNoticeSchema,
  ContextCheckpointSchema,
  ContextPayloadSchema,
  parseTurnContext,
  serializeJson
}
