import {
  MAX_VERIFY_COMMAND_CHARS,
  ResumeAgentInputSchema,
  SessionIdSchema,
  SteerAgentInputSchema,
  SubagentEventRecordSchema,
  SubagentOwnedPathSchema,
  SubagentRoleIdSchema,
  SubagentRunRecordSchema,
  SubagentRunStateSchema,
  SubagentWorktreeDiffStatSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

const SubagentRunIdSchema = z.string().trim().min(1).max(128)
const SubagentWorkerIdSchema = z.string().trim().min(1).max(128)

const MAX_AGENT_REASON_CHARS = 512
const MAX_AGENT_EVENT_LIMIT = 500
const MAX_WORKTREE_DIFF_BYTES = 2 * 1024 * 1024

const AgentsListRunsRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  parentRunId: SubagentRunIdSchema.optional(),
  states: z.array(SubagentRunStateSchema).min(1).max(16).optional()
})

const AgentsListRunsResponseSchema = z.array(SubagentRunRecordSchema)

const AgentsGetRunDetailRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runId: SubagentRunIdSchema,
  eventLimit: z.number().int().min(1).max(MAX_AGENT_EVENT_LIMIT).optional(),
  afterTimestamp: z.number().int().nonnegative().optional()
})

const SubagentTranscriptPartSchema = z.strictObject({
  kind: z.enum(['text', 'reasoning', 'tool', 'instruction']),
  text: z.string().max(32_768),
  toolCallId: z.string().optional(),
  isError: z.boolean().optional(),
  toolInput: z.record(z.string(), z.json()).optional(),
  toolOutput: z.string().max(16_384).optional(),
  toolDetail: z.string().max(512).optional(),
  toolSummary: z.string().max(512).optional(),
  durationMs: z.number().int().nonnegative().optional()
})
type SubagentTranscriptPart = z.output<typeof SubagentTranscriptPartSchema>

const AgentsGetRunDetailResponseSchema = z.strictObject({
  run: SubagentRunRecordSchema,
  events: z.array(SubagentEventRecordSchema),
  transcript: z.array(SubagentTranscriptPartSchema).max(200).optional(),
  hasHistory: z.boolean(),
  resumeUnavailableReason: z.string().trim().min(1).max(MAX_AGENT_REASON_CHARS).optional()
})

const AgentsSteerRequestSchema = SteerAgentInputSchema.extend({ sessionId: SessionIdSchema })

const AgentsSteerResponseSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  workerId: SubagentWorkerIdSchema,
  role: SubagentRoleIdSchema,
  delivery: z.enum(['steered', 'resumed']),
  state: SubagentRunStateSchema,
  summary: z.string().optional(),
  error: z.string().optional(),
  run: SubagentRunRecordSchema.optional()
})

const AgentsWrapUpRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runId: SubagentRunIdSchema,
  reason: z.string().trim().min(1).max(MAX_AGENT_REASON_CHARS).optional()
})

const AgentsAbortRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runId: SubagentRunIdSchema,
  reason: z.string().trim().min(1).max(MAX_AGENT_REASON_CHARS).optional(),
  discardWorktree: z.boolean().optional()
})

const AgentsStopResponseSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  workerId: SubagentWorkerIdSchema,
  mode: z.enum(['wrap_up', 'abort']),
  state: SubagentRunStateSchema,
  summary: z.string().optional(),
  worktreeDiscarded: z.boolean().optional()
})

const AgentsResumeRequestSchema = ResumeAgentInputSchema.extend({ sessionId: SessionIdSchema })

const AgentsWorktreeDiffRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runId: SubagentRunIdSchema,
  filePath: SubagentOwnedPathSchema.optional(),
  maxDiffBytes: z.number().int().min(1_024).max(MAX_WORKTREE_DIFF_BYTES).optional()
})

const AgentsWorktreeDiffFileSchema = z.strictObject({
  path: z.string().min(1).max(512),
  status: z.enum(['added', 'modified', 'deleted']),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  binary: z.boolean()
})

const AgentsWorktreeDiffResponseSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  workerId: SubagentWorkerIdSchema,
  files: z.array(AgentsWorktreeDiffFileSchema).max(1_000),
  diffStat: SubagentWorktreeDiffStatSchema,
  diffText: z.string()
})

const AgentsMergeWorktreeRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runId: SubagentRunIdSchema,
  verifyCommand: z.string().trim().min(1).max(MAX_VERIFY_COMMAND_CHARS).optional(),
  requiredChecks: z.array(z.string().trim().min(1).max(MAX_VERIFY_COMMAND_CHARS)).max(16).optional()
})

const AgentsMergeWorktreeResponseSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  workerId: SubagentWorkerIdSchema,
  committed: z.boolean(),
  rolledBack: z.boolean(),
  stage: z.string().trim().min(1).max(128),
  reason: z.string().optional(),
  appliedFiles: z.array(z.string().min(1).max(512)).max(1_000),
  conflicts: z.array(z.string().min(1).max(512)).max(256).optional(),
  run: SubagentRunRecordSchema
})

const AgentsDiscardWorktreeRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runId: SubagentRunIdSchema,
  reason: z.string().trim().min(1).max(MAX_AGENT_REASON_CHARS).optional()
})

const AgentsDiscardWorktreeResponseSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  workerId: SubagentWorkerIdSchema,
  discarded: z.boolean(),
  run: SubagentRunRecordSchema
})

const SUBAGENT_DELTA_STREAMS = [
  'text',
  'reasoning',
  'output',
  'stdout',
  'stderr',
  'preview'
] as const
const SubagentDeltaStreamSchema = z.enum(SUBAGENT_DELTA_STREAMS)

const SubagentDeltaFrameSchema = z.strictObject({
  type: z.literal('subagent.delta'),
  sessionId: SessionIdSchema,
  subagentRunId: SubagentRunIdSchema,
  workerId: SubagentWorkerIdSchema.optional(),
  toolCallId: z.string().trim().min(1).max(200).optional(),
  stream: SubagentDeltaStreamSchema,
  step: z.number().int().nonnegative(),
  delta: z.string(),
  timestamp: z.number().int().nonnegative()
})

const SubagentUpsertFrameSchema = z.strictObject({
  type: z.literal('subagent.upsert'),
  sessionId: SessionIdSchema,
  run: SubagentRunRecordSchema
})

const SubagentEventFrameSchema = z.strictObject({
  type: z.literal('subagent.event'),
  sessionId: SessionIdSchema,
  event: SubagentEventRecordSchema
})

const SubagentRemovedFrameSchema = z.strictObject({
  type: z.literal('subagent.removed'),
  sessionId: SessionIdSchema,
  subagentRunId: SubagentRunIdSchema,
  reason: z.string().trim().min(1).max(MAX_AGENT_REASON_CHARS).optional()
})

const SubagentIpcEventSchema = z.discriminatedUnion('type', [
  SubagentDeltaFrameSchema,
  SubagentUpsertFrameSchema,
  SubagentEventFrameSchema,
  SubagentRemovedFrameSchema
])

type AgentsListRunsRequest = z.output<typeof AgentsListRunsRequestSchema>
type AgentsListRunsResponse = z.output<typeof AgentsListRunsResponseSchema>
type AgentsGetRunDetailRequest = z.output<typeof AgentsGetRunDetailRequestSchema>
type AgentsGetRunDetailResponse = z.output<typeof AgentsGetRunDetailResponseSchema>
type AgentsSteerRequest = z.output<typeof AgentsSteerRequestSchema>
type AgentsSteerResponse = z.output<typeof AgentsSteerResponseSchema>
type AgentsWrapUpRequest = z.output<typeof AgentsWrapUpRequestSchema>
type AgentsAbortRequest = z.output<typeof AgentsAbortRequestSchema>
type AgentsStopResponse = z.output<typeof AgentsStopResponseSchema>
type AgentsResumeRequest = z.output<typeof AgentsResumeRequestSchema>
type AgentsWorktreeDiffRequest = z.output<typeof AgentsWorktreeDiffRequestSchema>
type AgentsWorktreeDiffFile = z.output<typeof AgentsWorktreeDiffFileSchema>
type AgentsWorktreeDiffResponse = z.output<typeof AgentsWorktreeDiffResponseSchema>
type AgentsMergeWorktreeRequest = z.output<typeof AgentsMergeWorktreeRequestSchema>
type AgentsMergeWorktreeResponse = z.output<typeof AgentsMergeWorktreeResponseSchema>
type AgentsDiscardWorktreeRequest = z.output<typeof AgentsDiscardWorktreeRequestSchema>
type AgentsDiscardWorktreeResponse = z.output<typeof AgentsDiscardWorktreeResponseSchema>
type SubagentDeltaStream = z.output<typeof SubagentDeltaStreamSchema>
type SubagentDeltaFrame = z.output<typeof SubagentDeltaFrameSchema>
type SubagentUpsertFrame = z.output<typeof SubagentUpsertFrameSchema>
type SubagentEventFrame = z.output<typeof SubagentEventFrameSchema>
type SubagentRemovedFrame = z.output<typeof SubagentRemovedFrameSchema>
type SubagentIpcEvent = z.output<typeof SubagentIpcEventSchema>

export type {
  AgentsAbortRequest,
  AgentsDiscardWorktreeRequest,
  AgentsDiscardWorktreeResponse,
  AgentsGetRunDetailRequest,
  AgentsGetRunDetailResponse,
  AgentsListRunsRequest,
  AgentsListRunsResponse,
  AgentsMergeWorktreeRequest,
  AgentsMergeWorktreeResponse,
  AgentsResumeRequest,
  AgentsSteerRequest,
  AgentsSteerResponse,
  AgentsStopResponse,
  AgentsWorktreeDiffFile,
  AgentsWorktreeDiffRequest,
  AgentsWorktreeDiffResponse,
  AgentsWrapUpRequest,
  SubagentDeltaFrame,
  SubagentDeltaStream,
  SubagentEventFrame,
  SubagentIpcEvent,
  SubagentRemovedFrame,
  SubagentTranscriptPart,
  SubagentUpsertFrame
}
export {
  AgentsAbortRequestSchema,
  AgentsDiscardWorktreeRequestSchema,
  AgentsDiscardWorktreeResponseSchema,
  AgentsGetRunDetailRequestSchema,
  AgentsGetRunDetailResponseSchema,
  AgentsListRunsRequestSchema,
  AgentsListRunsResponseSchema,
  AgentsMergeWorktreeRequestSchema,
  AgentsMergeWorktreeResponseSchema,
  AgentsResumeRequestSchema,
  AgentsSteerRequestSchema,
  AgentsSteerResponseSchema,
  AgentsStopResponseSchema,
  AgentsWorktreeDiffFileSchema,
  AgentsWorktreeDiffRequestSchema,
  AgentsWorktreeDiffResponseSchema,
  AgentsWrapUpRequestSchema,
  SUBAGENT_DELTA_STREAMS,
  SubagentDeltaFrameSchema,
  SubagentDeltaStreamSchema,
  SubagentEventFrameSchema,
  SubagentIpcEventSchema,
  SubagentRemovedFrameSchema,
  SubagentTranscriptPartSchema,
  SubagentUpsertFrameSchema
}
