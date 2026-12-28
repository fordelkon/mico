import * as z from 'zod'
import {
  BUILTIN_SUBAGENT_ROLES,
  type DelegateTaskInput,
  type DelegateTaskResult,
  MAX_DELEGATION_DEPTH,
  MAX_OWNED_PATHS,
  MAX_SUBAGENT_STEPS,
  MAX_SUBAGENT_TIMEOUT_SECONDS,
  MAX_VERIFY_COMMAND_CHARS,
  type SendAgentInput,
  type SpawnAgentInput,
  type SpawnAgentSpec,
  type StopAgentInput,
  SUBAGENT_CONTEXT_MODES,
  SUBAGENT_EVENT_KINDS,
  SUBAGENT_FORK_FALLBACK_REASONS,
  SUBAGENT_ISOLATION_MODES,
  SUBAGENT_MERGE_MODES,
  SUBAGENT_OUTPUT_FORMATS,
  SUBAGENT_PREMISE_KINDS,
  SUBAGENT_RUN_STATES,
  SUBAGENT_STATUSES,
  SUBAGENT_STREAM_DELTA_KINDS,
  SUBAGENT_WORKTREE_STATES,
  type SubagentBudgetSnapshot,
  type SubagentControlCommand,
  type SubagentDelegationCapability,
  type SubagentEventRecord,
  type SubagentLaunchResult,
  type SubagentMcpGate,
  type SubagentPremise,
  type SubagentProfile,
  type SubagentRunRecord,
  type SubagentStreamEvent,
  type SubagentUsage,
  type SubagentWorktreeDiffStat,
  type SubagentWorktreeInfo,
  type WaitAgentsInput
} from '../types/subagent'
import { ThinkingSelectionSchema } from './chat'
import { ApprovalModeSchema, SandboxModeSchema } from './permissions'
import { TaskGraphNodeIdSchema } from './task-graph'

const SubagentRoleIdSchema = z.string().trim().min(1).max(64)
const SubagentRunIdSchema = z.string().trim().min(1).max(128)
const SubagentWorkerIdSchema = z.string().trim().min(1).max(128)
const SubagentSessionIdSchema = z.string().trim().min(1)
const workerSteps = z.number().int().min(1).max(MAX_SUBAGENT_STEPS)
const workerTimeoutMs = z
  .number()
  .int()
  .min(1_000)
  .max(MAX_SUBAGENT_TIMEOUT_SECONDS * 1_000)
const artifactHandleSchema = z.string().regex(/^[a-f0-9]{24}$/)

const BuiltInSubagentRoleSchema = z.enum(BUILTIN_SUBAGENT_ROLES)

const SubagentOwnedPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((value) => !value.includes('\0'), 'Owned path must not contain NUL bytes.')
  .refine(
    (value) => !value.startsWith('/') && !value.startsWith('\\') && !/^[A-Za-z]:/.test(value),
    'Owned path must be workspace-relative.'
  )
  .refine(
    (value) =>
      !value
        .replaceAll('\\', '/')
        .split('/')
        .some((segment) => segment === '..'),
    'Owned path must not escape the workspace via "..".'
  )

const SubagentContextModeSchema = z.enum(SUBAGENT_CONTEXT_MODES)
const SubagentIsolationModeSchema = z.enum(SUBAGENT_ISOLATION_MODES)
const SubagentMergeModeSchema = z.enum(SUBAGENT_MERGE_MODES)
const SubagentOutputFormatSchema = z.enum(SUBAGENT_OUTPUT_FORMATS)
const SubagentStatusSchema = z.enum(SUBAGENT_STATUSES)
const SubagentRunStateSchema = z.enum(SUBAGENT_RUN_STATES)
const SubagentWorktreeStateSchema = z.enum(SUBAGENT_WORKTREE_STATES)
const SubagentEventKindSchema = z.enum(SUBAGENT_EVENT_KINDS)
const SubagentStreamDeltaKindSchema = z.enum(SUBAGENT_STREAM_DELTA_KINDS)
const SubagentPremiseKindSchema = z.enum(SUBAGENT_PREMISE_KINDS)
const SubagentForkFallbackReasonSchema = z.enum(SUBAGENT_FORK_FALLBACK_REASONS)

const SubagentPremiseSchema = z.strictObject({
  kind: SubagentPremiseKindSchema,
  source: z.string().trim().min(1).max(256),
  claim: z.string().trim().min(1).max(512)
}) satisfies z.ZodType<SubagentPremise>

const SubagentMcpGateSchema = z.strictObject({
  readOnlyOnly: z.boolean().optional(),
  excludeDestructive: z.boolean().optional()
}) satisfies z.ZodType<SubagentMcpGate>

const SubagentDelegationCapabilitySchema = z.union([
  z.literal(false),
  z.strictObject({
    maxDepth: z.number().int().min(1).max(MAX_DELEGATION_DEPTH)
  })
]) satisfies z.ZodType<SubagentDelegationCapability>

const SubagentProfileSchema = z.strictObject({
  id: SubagentRoleIdSchema,
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(512),
  instructions: z.string().trim().min(1).max(8_192),
  allowedTools: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
  mcpGate: SubagentMcpGateSchema.optional(),
  contextMode: SubagentContextModeSchema,
  sandboxMode: SandboxModeSchema.optional(),
  approvalMode: ApprovalModeSchema.optional(),
  mergePolicy: SubagentMergeModeSchema.optional(),
  modelKey: z.string().trim().min(1).max(128).optional(),
  thinkingEffort: ThinkingSelectionSchema.optional(),
  maxSteps: workerSteps,
  maxToolCalls: z.number().int().min(1).max(500),
  maxInputTokens: z.number().int().min(4_096).max(1_000_000),
  timeoutMs: workerTimeoutMs,
  canDelegate: SubagentDelegationCapabilitySchema.optional()
}) satisfies z.ZodType<SubagentProfile>

const DelegateTaskInputSchema = z.strictObject({
  role: SubagentRoleIdSchema.optional().describe(
    "Subagent profile ID (built-in: 'explorer', 'planner', 'verifier', 'adversary', 'coder', or a custom registered profile). Defaults to 'explorer' for fresh tasks; optional when resuming via resumeWorkerId."
  ),
  task: z
    .string()
    .trim()
    .min(1)
    .max(4_096)
    .optional()
    .describe(
      'Clear, self-contained assignment for a new worker. Required unless resumeWorkerId and followUp are provided.'
    ),
  resumeWorkerId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Optional workerId from a previous DelegateTask result in this session to resume with warm worker history.'
    ),
  followUp: z
    .string()
    .trim()
    .min(1)
    .max(4_096)
    .optional()
    .describe('Follow-up instruction sent to an existing worker when resumeWorkerId is provided.'),
  contextMode: SubagentContextModeSchema.optional().describe(
    "Optional context routing override: 'fresh' or 'isolated' for clean-room execution, or 'fork' to inherit a warm parent KV-cache prefix (falls back to 'isolated' when cache is cold or worker model differs)."
  ),
  outputFormat: SubagentOutputFormatSchema.optional().describe(
    "Optional report format: 'markdown' (default) or 'json' for validated structured output with one repair retry."
  ),
  ownedPaths: z
    .array(SubagentOwnedPathSchema)
    .min(1)
    .max(MAX_OWNED_PATHS)
    .optional()
    .describe(
      'Optional workspace-relative file, directory, or glob paths scoping a writable subagent (recommended for concurrent writers to enforce disjoint write scopes; required for isolationMode: "worktree").'
    ),
  verifyCommand: z
    .string()
    .trim()
    .min(1)
    .max(MAX_VERIFY_COMMAND_CHARS)
    .optional()
    .describe(
      'Optional deterministic verification command executed against the staged patch transaction before committing writable worker changes into the main workspace.'
    )
}) satisfies z.ZodType<DelegateTaskInput>

const SubagentUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  stepsWithUsage: z.number().int().nonnegative()
}) satisfies z.ZodType<SubagentUsage>

const SubagentBudgetSnapshotSchema = z.strictObject({
  stepsUsed: z.number().int().nonnegative(),
  maxSteps: z.number().int().nonnegative(),
  toolCallsUsed: z.number().int().nonnegative(),
  maxToolCalls: z.number().int().nonnegative(),
  inputTokensUsed: z.number().int().nonnegative(),
  maxInputTokens: z.number().int().positive(),
  elapsedMs: z.number().int().nonnegative(),
  timeoutMs: z.number().int().nonnegative()
}) satisfies z.ZodType<SubagentBudgetSnapshot>

const SubagentWorktreeDiffStatSchema = z.strictObject({
  filesChanged: z.number().int().nonnegative(),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  paths: z.array(z.string().min(1).max(512)).max(1_000)
}) satisfies z.ZodType<SubagentWorktreeDiffStat>

const SubagentWorktreeInfoSchema = z.strictObject({
  state: SubagentWorktreeStateSchema,
  worktreePath: z.string().trim().min(1).max(1024).optional(),
  branchName: z.string().trim().min(1).max(256).optional(),
  baseCommit: z.string().trim().min(1).max(128).optional(),
  headCommit: z.string().trim().min(1).max(128).optional(),
  ownedPaths: z.array(SubagentOwnedPathSchema).max(MAX_OWNED_PATHS).optional(),
  diffStat: SubagentWorktreeDiffStatSchema.optional(),
  conflictFiles: z.array(z.string().min(1).max(512)).max(256).optional(),
  mergePolicy: SubagentMergeModeSchema
}) satisfies z.ZodType<SubagentWorktreeInfo>

const SubagentRunRecordSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  sessionId: SubagentSessionIdSchema,
  parentRunId: SubagentRunIdSchema.optional(),
  parentToolCallId: z.string().trim().min(1).max(200).optional(),
  workerId: SubagentWorkerIdSchema,
  role: SubagentRoleIdSchema,
  title: z.string().trim().min(1).max(160).optional(),
  taskNodeId: TaskGraphNodeIdSchema.optional(),
  task: z.string().trim().min(1).max(4_096),
  premises: z.array(SubagentPremiseSchema).max(16).optional(),
  state: SubagentRunStateSchema,
  contextMode: SubagentContextModeSchema,
  effectiveContextMode: SubagentContextModeSchema.optional(),
  forkFallbackReason: SubagentForkFallbackReasonSchema.optional(),
  isolationMode: SubagentIsolationModeSchema,
  sandboxMode: SandboxModeSchema,
  approvalMode: ApprovalModeSchema,
  delegationDepth: z.number().int().min(1).max(MAX_DELEGATION_DEPTH),
  modelKey: z.string().trim().min(1).max(128).optional(),
  budget: SubagentBudgetSnapshotSchema,
  usage: SubagentUsageSchema,
  worktree: SubagentWorktreeInfoSchema.optional(),
  pendingApprovalId: z.uuid().optional(),
  summary: z.string().optional(),
  artifactHandle: artifactHandleSchema.optional(),
  structuredOutput: z.json().optional(),
  error: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional()
}) satisfies z.ZodType<SubagentRunRecord>

const SubagentEventRecordSchema = z.strictObject({
  id: z.string().trim().min(1).max(128),
  runId: SubagentRunIdSchema,
  sessionId: SubagentSessionIdSchema,
  workerId: SubagentWorkerIdSchema,
  role: SubagentRoleIdSchema,
  kind: SubagentEventKindSchema,
  state: SubagentRunStateSchema.optional(),
  message: z.string().max(4_096).optional(),
  toolCallId: z.string().trim().min(1).max(200).optional(),
  toolName: z.string().trim().min(1).max(128).optional(),
  approvalId: z.uuid().optional(),
  payload: z.record(z.string(), z.json()).optional(),
  timestamp: z.number().int().nonnegative()
}) satisfies z.ZodType<SubagentEventRecord>

const SubagentStreamEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('run_snapshot'),
    run: SubagentRunRecordSchema
  }),
  z.strictObject({
    type: z.literal('event'),
    event: SubagentEventRecordSchema
  }),
  z.strictObject({
    type: z.literal('output_delta'),
    runId: SubagentRunIdSchema,
    workerId: SubagentWorkerIdSchema,
    stream: SubagentStreamDeltaKindSchema.optional(),
    toolCallId: z.string().trim().min(1).max(200).optional(),
    delta: z.string(),
    timestamp: z.number().int().nonnegative()
  })
]) satisfies z.ZodType<SubagentStreamEvent>

const SubagentControlCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('send'),
    sessionId: SubagentSessionIdSchema,
    runId: SubagentRunIdSchema,
    message: z.string().trim().min(1).max(4_096)
  }),
  z.strictObject({
    action: z.literal('stop'),
    sessionId: SubagentSessionIdSchema,
    runId: SubagentRunIdSchema,
    reason: z.string().trim().min(1).max(512).optional()
  }),
  z.strictObject({
    action: z.literal('merge'),
    sessionId: SubagentSessionIdSchema,
    runId: SubagentRunIdSchema,
    verifyCommand: z.string().trim().min(1).max(MAX_VERIFY_COMMAND_CHARS).optional()
  }),
  z.strictObject({
    action: z.literal('discard'),
    sessionId: SubagentSessionIdSchema,
    runId: SubagentRunIdSchema,
    reason: z.string().trim().min(1).max(512).optional()
  }),
  z.strictObject({
    action: z.literal('list'),
    sessionId: SubagentSessionIdSchema
  })
]) satisfies z.ZodType<SubagentControlCommand>

const workerTask = z.string().trim().min(1).max(4_096)
const workerOptions = {
  role: SubagentRoleIdSchema.optional().describe('Available worker role. Defaults to explorer.'),
  title: z.string().trim().min(1).max(160).optional(),
  taskNodeId: TaskGraphNodeIdSchema.optional().describe(
    'Optional TaskGraph nodeId to bind this worker to (inherits role, title, scopeFiles, and isolationMode, and syncs completion/failure back to the DAG).'
  ),
  premises: z.array(SubagentPremiseSchema).max(16).optional(),
  contextMode: SubagentContextModeSchema.optional(),
  isolationMode: SubagentIsolationModeSchema.optional().describe(
    "Workspace isolation mode: 'shared-workspace' (default for single writable workers), 'worktree' for isolated branch/patch review, or 'shared-readonly' for read-only workers."
  ),
  mergePolicy: SubagentMergeModeSchema.optional(),
  outputFormat: SubagentOutputFormatSchema.optional(),
  ownedPaths: z
    .array(SubagentOwnedPathSchema)
    .min(1)
    .max(MAX_OWNED_PATHS)
    .optional()
    .describe(
      'Optional workspace-relative paths scoping a writable worker (recommended for concurrent writers to enforce disjoint write scopes; required for isolationMode: "worktree").'
    ),
  verifyCommand: z.string().trim().min(1).max(MAX_VERIFY_COMMAND_CHARS).optional()
}

// These restrictions can also be shared across a batch. The tighter limit wins.
const workerLimits = {
  sandboxMode: SandboxModeSchema.optional(),
  approvalMode: ApprovalModeSchema.optional(),
  maxSteps: workerSteps.optional(),
  timeoutMs: workerTimeoutMs.optional()
}

const SpawnAgentSpecSchema = z.strictObject({
  task: workerTask,
  ...workerOptions,
  ...workerLimits
}) satisfies z.ZodType<SpawnAgentSpec>

// Interactive models describe assignments. The host owns scheduling and budgets.
const ManagedSpawnAgentSpecSchema = SpawnAgentSpecSchema.omit({ maxSteps: true, timeoutMs: true })

type SpawnAgentDeclarationOptions = {
  readonly foregroundOnly?: boolean
  readonly managedDelegation?: boolean
  readonly writableWorkers?: boolean
  readonly includePremises?: boolean
}

/**
 * Builds a capability-pruned provider declaration schema for `SpawnAgent`.
 * Advertises a lean `{ agents: [...] }` shape (eliminating root-vs-agents field
 * duplication and avoiding JSON Schema `$ref`/`$defs`) while keeping server-side
 * `SpawnAgentInputSchema` backward-compatible with both `{ task, ... }` and `{ agents: [...] }`.
 */
function buildSpawnAgentDeclarationSchema(options: SpawnAgentDeclarationOptions = {}): z.ZodObject {
  const foregroundOnly = options.foregroundOnly === true
  const managedDelegation = options.managedDelegation === true
  const writableWorkers = options.writableWorkers === true
  const includePremises = options.includePremises === true

  let assignmentSchema: z.ZodObject = z.strictObject({
    role: SubagentRoleIdSchema.optional().describe('Worker role. Defaults to explorer.'),
    title: z.string().trim().min(1).max(160).optional(),
    task: workerTask,
    taskNodeId: TaskGraphNodeIdSchema.optional(),
    contextMode: SubagentContextModeSchema.optional(),
    outputFormat: SubagentOutputFormatSchema.optional()
  })

  if (includePremises) {
    assignmentSchema = assignmentSchema.extend({
      premises: z.array(SubagentPremiseSchema).max(16).optional()
    })
  }

  if (writableWorkers) {
    assignmentSchema = assignmentSchema.extend({
      ownedPaths: z
        .array(SubagentOwnedPathSchema)
        .min(1)
        .max(MAX_OWNED_PATHS)
        .optional()
        .describe(
          'Optional workspace-relative write scope (recommended for concurrent writers; required for worktree).'
        ),
      verifyCommand: z.string().trim().min(1).max(MAX_VERIFY_COMMAND_CHARS).optional(),
      isolationMode: SubagentIsolationModeSchema.optional().describe(
        "Isolation mode ('shared-workspace' default for writers, 'worktree' for isolated patch review)."
      ),
      mergePolicy: SubagentMergeModeSchema.optional()
    })
  }

  if (!managedDelegation) {
    assignmentSchema = assignmentSchema.extend({
      maxSteps: workerSteps.optional(),
      timeoutMs: workerTimeoutMs.optional()
    })
  }

  let declarationSchema: z.ZodObject = z.strictObject({
    agents: z.array(assignmentSchema).min(1).max(8).describe('One or more worker assignments.')
  })

  if (!foregroundOnly) {
    declarationSchema = declarationSchema.extend({
      background: z
        .boolean()
        .optional()
        .describe(
          'Omit to run all agents in parallel and wait for their results directly. Set background:true only when you have independent work to do concurrently or the user explicitly asked for background execution.'
        ),
      detached: z
        .boolean()
        .optional()
        .describe('Return before completion only when explicitly requested.')
    })
  }

  if (writableWorkers || !foregroundOnly) {
    declarationSchema = declarationSchema.extend({
      sandboxMode: SandboxModeSchema.optional(),
      approvalMode: ApprovalModeSchema.optional()
    })
  }

  return declarationSchema
}

const ManagedSpawnAgentDeclarationSchema = buildSpawnAgentDeclarationSchema({
  managedDelegation: true,
  writableWorkers: true
})

const SpawnAgentInputSchema = z
  .strictObject({
    task: workerTask.optional().describe('Assignment for one worker. Omit when using agents.'),
    ...workerOptions,
    ...workerLimits,
    agents: z
      .array(SpawnAgentSpecSchema)
      .min(1)
      .max(8)
      .optional()
      .describe(
        'For a batch, put each task and its worker options inside agents. Only background, detached, sandboxMode, approvalMode, maxSteps and timeoutMs can apply to the whole batch.'
      ),
    background: z.boolean().optional().describe('Request background execution when available.'),
    detached: z
      .boolean()
      .optional()
      .describe(
        'With background:true only. Use only when the user wants the parent to return before completion.'
      )
  })
  .superRefine((value, ctx) => {
    const hasSingleTask = value.task !== undefined
    const hasBatch = value.agents !== undefined
    if (value.detached && !value.background) {
      ctx.addIssue({
        code: 'custom',
        path: ['detached'],
        message: 'Detached work requires background:true.'
      })
    }
    if (!hasSingleTask && !hasBatch) {
      ctx.addIssue({
        code: 'custom',
        path: ['task'],
        message: 'Provide either task for a single agent or agents for batch spawning.'
      })
    }
    if (hasSingleTask && hasBatch) {
      ctx.addIssue({
        code: 'custom',
        path: ['agents'],
        message: 'Provide either task or agents, not both.'
      })
    }
    if (hasBatch) {
      // Group all misplaced fields so callers can repair the batch in one retry.
      const misplaced = Object.entries(value)
        .filter(([key, field]) => field !== undefined && Object.hasOwn(workerOptions, key))
        .map(([key]) => key)
      if (misplaced.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['agents'],
          message: `Move ${misplaced.join(', ')} into the corresponding entries in agents.`
        })
      }
    }
  }) satisfies z.ZodType<SpawnAgentInput>

const SendAgentInputSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  message: z.string().trim().min(1).max(4_096),
  replyTo: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('The messageId of the unanswered question. A stale reply cannot reopen a worker.'),
  wait: z.boolean().optional(),
  timeoutMs: workerTimeoutMs
    .optional()
    .describe(
      'Limit how long to wait for the reply in milliseconds. The worker keeps its execution budget.'
    )
}) satisfies z.ZodType<SendAgentInput>

const waitTargets = z.array(SubagentRunIdSchema).min(1).max(16)
const waitMode = z.enum(['all', 'any']).optional()
const WaitAgentsInputSchema = z.strictObject({
  runIds: waitTargets,
  mode: waitMode,
  timeoutMs: z.number().int().min(1_000).max(300_000).optional()
}) satisfies z.ZodType<WaitAgentsInput>

const ManagedWaitAgentsInputSchema = z.strictObject({
  runIds: waitTargets.optional(),
  mode: waitMode
})
const ManagedSendAgentInputSchema = SendAgentInputSchema.omit({ timeoutMs: true })
const ForegroundSendAgentDeclarationSchema = SendAgentInputSchema.pick({
  runId: true,
  message: true
})

const StopAgentInputSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  reason: z.string().trim().min(1).max(512).optional(),
  discardWorktree: z.boolean().optional()
}) satisfies z.ZodType<StopAgentInput>

const SubagentLaunchResultSchema = z.strictObject({
  runId: SubagentRunIdSchema,
  workerId: SubagentWorkerIdSchema,
  role: SubagentRoleIdSchema,
  taskNodeId: TaskGraphNodeIdSchema.optional(),
  state: SubagentRunStateSchema,
  contextMode: SubagentContextModeSchema,
  isolationMode: SubagentIsolationModeSchema,
  sandboxMode: SandboxModeSchema,
  approvalMode: ApprovalModeSchema,
  worktreePath: z.string().trim().min(1).max(1024).optional(),
  branchName: z.string().trim().min(1).max(256).optional()
}) satisfies z.ZodType<SubagentLaunchResult>

const DelegateTaskResultSchema = z.strictObject({
  workerId: SubagentWorkerIdSchema,
  role: SubagentRoleIdSchema,
  status: SubagentStatusSchema,
  summary: z.string(),
  artifactHandle: artifactHandleSchema.optional(),
  structuredOutput: z.json().optional(),
  usage: SubagentUsageSchema,
  stepsUsed: z.number().int().nonnegative(),
  delegationDepth: z.number().int().min(1).max(MAX_DELEGATION_DEPTH),
  effectiveContextMode: SubagentContextModeSchema.optional(),
  forkFallbackReason: SubagentForkFallbackReasonSchema.optional(),
  resumed: z.boolean().optional(),
  appliedFiles: z.array(z.string()).optional(),
  patchCommitted: z.boolean().optional(),
  patchRolledBack: z.boolean().optional(),
  error: z.string().optional()
}) satisfies z.ZodType<DelegateTaskResult>

function parseDelegateTaskResult(content: string): DelegateTaskResult | undefined {
  try {
    const parsed = DelegateTaskResultSchema.safeParse(JSON.parse(content))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export {
  BuiltInSubagentRoleSchema,
  buildSpawnAgentDeclarationSchema,
  DelegateTaskInputSchema,
  DelegateTaskResultSchema,
  ForegroundSendAgentDeclarationSchema,
  ManagedSendAgentInputSchema,
  ManagedSpawnAgentDeclarationSchema,
  ManagedSpawnAgentSpecSchema,
  ManagedWaitAgentsInputSchema,
  parseDelegateTaskResult,
  SendAgentInputSchema,
  type SpawnAgentDeclarationOptions,
  SpawnAgentInputSchema,
  SpawnAgentSpecSchema,
  StopAgentInputSchema,
  SubagentBudgetSnapshotSchema,
  SubagentContextModeSchema,
  SubagentControlCommandSchema,
  SubagentDelegationCapabilitySchema,
  SubagentEventKindSchema,
  SubagentEventRecordSchema,
  SubagentForkFallbackReasonSchema,
  SubagentIsolationModeSchema,
  SubagentLaunchResultSchema,
  SubagentMcpGateSchema,
  SubagentMergeModeSchema,
  SubagentOutputFormatSchema,
  SubagentOwnedPathSchema,
  SubagentPremiseKindSchema,
  SubagentPremiseSchema,
  SubagentProfileSchema,
  SubagentRoleIdSchema,
  SubagentRunRecordSchema,
  SubagentRunStateSchema,
  SubagentStatusSchema,
  SubagentStreamDeltaKindSchema,
  SubagentStreamEventSchema,
  SubagentUsageSchema,
  SubagentWorktreeDiffStatSchema,
  SubagentWorktreeInfoSchema,
  SubagentWorktreeStateSchema,
  WaitAgentsInputSchema
}
