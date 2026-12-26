import * as z from 'zod'
import {
  BUILTIN_SUBAGENT_ROLES,
  type DelegateTaskInput,
  type DelegateTaskResult,
  MAX_DELEGATION_DEPTH,
  MAX_OWNED_PATHS,
  MAX_VERIFY_COMMAND_CHARS,
  SUBAGENT_CONTEXT_MODES,
  SUBAGENT_FORK_FALLBACK_REASONS,
  SUBAGENT_OUTPUT_FORMATS,
  SUBAGENT_STATUSES,
  type SubagentDelegationCapability,
  type SubagentMcpGate,
  type SubagentProfile,
  type SubagentUsage
} from '../types/subagent'
import { ThinkingSelectionSchema } from './chat'
import { PermissionModeSchema } from './permissions'

const SubagentRoleIdSchema = z.string().trim().min(1).max(64)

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
const SubagentOutputFormatSchema = z.enum(SUBAGENT_OUTPUT_FORMATS)
const SubagentStatusSchema = z.enum(SUBAGENT_STATUSES)
const SubagentForkFallbackReasonSchema = z.enum(SUBAGENT_FORK_FALLBACK_REASONS)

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
  permissionMode: PermissionModeSchema.optional(),
  modelKey: z.string().trim().min(1).max(128).optional(),
  thinkingEffort: ThinkingSelectionSchema.optional(),
  maxSteps: z.number().int().min(1).max(20),
  maxToolCalls: z.number().int().min(1).max(64),
  maxInputTokens: z.number().int().min(4_096).max(256_000),
  timeoutMs: z.number().int().min(1_000).max(300_000),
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
    "Optional context routing override: 'isolated' for clean-room execution or 'fork' to inherit a warm parent KV-cache prefix (falls back to 'isolated' when cache is cold or worker model differs)."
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
      'Workspace-relative file, directory, or glob paths exclusively leased to a writable subagent (required when the profile includes Write, Edit, or Bash).'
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

const DelegateTaskResultSchema = z.strictObject({
  workerId: z.string().min(1).max(128),
  role: SubagentRoleIdSchema,
  status: SubagentStatusSchema,
  summary: z.string(),
  artifactHandle: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .optional(),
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
  DelegateTaskInputSchema,
  DelegateTaskResultSchema,
  parseDelegateTaskResult,
  SubagentContextModeSchema,
  SubagentDelegationCapabilitySchema,
  SubagentForkFallbackReasonSchema,
  SubagentMcpGateSchema,
  SubagentOutputFormatSchema,
  SubagentOwnedPathSchema,
  SubagentProfileSchema,
  SubagentRoleIdSchema,
  SubagentStatusSchema,
  SubagentUsageSchema
}
