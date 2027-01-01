import * as z from 'zod'
import {
  CODE_MODE_EPOCH_PHASES,
  CODE_MODE_INNER_CALL_STATUSES,
  CODE_MODE_NAMESPACES,
  CODE_MODE_POLICIES,
  type CodeModeExecutionEvent,
  type CodeModeInnerCallRecord,
  type CodeModeInput,
  type CodeModeMetrics,
  MAX_CODE_PROGRAM_CHARS,
  type ToolOutputSchema
} from '../types/code-mode'

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)
const artifactHandle = z.string().regex(/^[a-f0-9]{24}$/)

const CodeModeLoadoutSchema = z.enum(CODE_MODE_POLICIES)
const CodeModeNamespaceSchema = z.enum(CODE_MODE_NAMESPACES)
const CodeModeInnerCallStatusSchema = z.enum(CODE_MODE_INNER_CALL_STATUSES)
const CodeModeEpochPhaseSchema = z.enum(CODE_MODE_EPOCH_PHASES)

const CodeModeInputSchema = z.strictObject({
  code: z.string().min(1).max(MAX_CODE_PROGRAM_CHARS),
  timeoutMs: z.number().int().min(100).max(120_000).optional()
}) satisfies z.ZodType<CodeModeInput>

const ToolOutputSchemaSchema = z.strictObject({
  jsonSchema: z.record(z.string(), z.json()),
  description: z.string().trim().min(1).max(512).optional(),
  schemaDigest: sha256Hex.optional()
}) satisfies z.ZodType<ToolOutputSchema>

const CodeModeInnerCallRecordSchema = z.strictObject({
  seq: z.number().int().positive(),
  toolCallId: z.string().trim().min(1).max(200),
  namespace: CodeModeNamespaceSchema,
  method: z.string().trim().min(1).max(128),
  toolName: z.string().trim().min(1).max(128),
  status: CodeModeInnerCallStatusSchema,
  replayed: z.boolean().optional(),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  approvalId: z.uuid().optional(),
  summary: z.string().max(1000).optional(),
  error: z.string().max(2048).optional()
}) satisfies z.ZodType<CodeModeInnerCallRecord>

const CodeModeMetricsSchema = z.strictObject({
  runtimeKind: z.string().trim().min(1).max(64),
  epochsRun: z.number().int().nonnegative(),
  rpcCalls: z.number().int().nonnegative(),
  liveRpcCalls: z.number().int().nonnegative(),
  replayedRpcCalls: z.number().int().nonnegative(),
  blockedRpcCalls: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  consoleBytes: z.number().int().nonnegative(),
  consoleTruncated: z.boolean(),
  rawResultBytes: z.number().int().nonnegative(),
  selectedResultBytes: z.number().int().nonnegative(),
  spillHandle: artifactHandle.optional()
}) satisfies z.ZodType<CodeModeMetrics>

const CodeModeExecutionEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('epoch_start'),
    toolCallId: z.string().trim().min(1).max(200),
    epoch: z.number().int().positive(),
    phase: CodeModeEpochPhaseSchema,
    timestamp: z.number().int().nonnegative()
  }),
  z.strictObject({
    type: z.literal('inner_call'),
    toolCallId: z.string().trim().min(1).max(200),
    epoch: z.number().int().positive(),
    call: CodeModeInnerCallRecordSchema,
    timestamp: z.number().int().nonnegative()
  }),
  z.strictObject({
    type: z.literal('console'),
    toolCallId: z.string().trim().min(1).max(200),
    epoch: z.number().int().positive(),
    stream: z.enum(['stdout', 'stderr']),
    chunk: z.string().max(16 * 1024),
    timestamp: z.number().int().nonnegative()
  }),
  z.strictObject({
    type: z.literal('approval_paused'),
    toolCallId: z.string().trim().min(1).max(200),
    epoch: z.number().int().positive(),
    seq: z.number().int().positive(),
    approvalId: z.uuid(),
    toolName: z.string().trim().min(1).max(128),
    reason: z.string().trim().min(1).max(1000).optional(),
    timestamp: z.number().int().nonnegative()
  }),
  z.strictObject({
    type: z.literal('completed'),
    toolCallId: z.string().trim().min(1).max(200),
    epoch: z.number().int().positive(),
    phase: CodeModeEpochPhaseSchema,
    metrics: CodeModeMetricsSchema,
    error: z.string().max(2048).optional(),
    timestamp: z.number().int().nonnegative()
  })
]) satisfies z.ZodType<CodeModeExecutionEvent>

const MutatedWorkspaceDetailsSchema = z.object({
  mutatedWorkspace: z.literal(true)
})

function hasMutatedWorkspaceFlag(
  details: Parameters<typeof MutatedWorkspaceDetailsSchema.safeParse>[0]
): boolean {
  return details !== undefined && MutatedWorkspaceDetailsSchema.safeParse(details).success
}

export {
  CodeModeEpochPhaseSchema,
  CodeModeExecutionEventSchema,
  CodeModeInnerCallRecordSchema,
  CodeModeInnerCallStatusSchema,
  CodeModeInputSchema,
  CodeModeLoadoutSchema,
  CodeModeMetricsSchema,
  CodeModeNamespaceSchema,
  MutatedWorkspaceDetailsSchema,
  ToolOutputSchemaSchema,
  hasMutatedWorkspaceFlag
}
