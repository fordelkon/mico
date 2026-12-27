import {
  type CodeModeLoadout,
  DEFAULT_AGENT_SETTINGS,
  EXCLUDABLE_TOOL_NAMES,
  MAX_SUBAGENT_STEPS,
  MAX_SUBAGENT_TIMEOUT_SECONDS,
  OS_SANDBOX_BACKENDS
} from '@mico/protocol'
import {
  ApprovalModeSchema,
  CodeModeLoadoutSchema,
  SandboxModeSchema,
  SandboxNetworkPolicySchema,
  ThinkingSelectionSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

const toolGroups = {
  read: ['Read', 'Grep', 'Glob'],
  change: ['Write', 'Edit'],
  shell: ['Bash'],
  mcp: ['CallMcpTool'],
  memory: ['RememberMemory', 'ForgetMemory']
} as const

const ExcludableToolNameSchema = z.enum(EXCLUDABLE_TOOL_NAMES)
const PromptPresetSchema = z.enum(['standard', 'frontier', 'minimal'])
const BashSandboxModeSchema = z.enum(['auto', ...OS_SANDBOX_BACKENDS])
/** Migrates legacy boolean `codeMode` values (`true -> 'hybrid'`, `false -> 'off'`) on read. */
const CodeModeSettingSchema = z.union([
  CodeModeLoadoutSchema,
  z.boolean().transform((enabled): CodeModeLoadout => (enabled ? 'hybrid' : 'off'))
])

const permissionBehavior = z.enum(['default', 'ask', 'block'])
const BackgroundModelSchema = z.string().trim().min(1).max(256)

const autoClassifyRuleList = z.array(z.string().trim().min(1).max(256)).max(32)

const AutoClassifyRulesSchema = z.strictObject({
  environment: autoClassifyRuleList.default([]),
  allow: autoClassifyRuleList.default([]),
  softDeny: autoClassifyRuleList.default([]),
  hardDeny: autoClassifyRuleList.default([])
})

const AutoClassifySettingsSchema = z.strictObject({
  model: BackgroundModelSchema.optional(),
  stage1Model: BackgroundModelSchema.optional(),
  timeoutMs: z.int().min(3_000).max(60_000).default(15_000),
  maxConsecutiveDenials: z.int().min(1).max(20).default(3),
  maxWindowDenials: z.int().min(1).max(50).default(10),
  rules: AutoClassifyRulesSchema.default({
    environment: [],
    allow: [],
    softDeny: [],
    hardDeny: []
  })
})

const AutoClassifyRulesPatchSchema = z.strictObject({
  environment: autoClassifyRuleList.optional(),
  allow: autoClassifyRuleList.optional(),
  softDeny: autoClassifyRuleList.optional(),
  hardDeny: autoClassifyRuleList.optional()
})

const AutoClassifySettingsPatchSchema = z.strictObject({
  model: BackgroundModelSchema.optional(),
  stage1Model: BackgroundModelSchema.optional(),
  timeoutMs: z.int().min(3_000).max(60_000),
  maxConsecutiveDenials: z.int().min(1).max(20),
  maxWindowDenials: z.int().min(1).max(50),
  rules: AutoClassifyRulesPatchSchema.optional()
})

const AgentPermissionsSchema = z.strictObject({
  read: permissionBehavior.default('default'),
  change: permissionBehavior.default('default'),
  shell: permissionBehavior.default('default'),
  mcp: permissionBehavior.default('default'),
  memory: permissionBehavior.default('default'),
  autoAllowSafeCommands: z.boolean().default(true),
  protectSensitiveReads: z.boolean().default(true),
  blockDangerousCommands: z.boolean().default(true),
  autoClassify: AutoClassifySettingsSchema.prefault({})
})

const AgentPermissionsPatchSchema = z.strictObject({
  read: permissionBehavior.optional(),
  change: permissionBehavior.optional(),
  shell: permissionBehavior.optional(),
  mcp: permissionBehavior.optional(),
  memory: permissionBehavior.optional(),
  autoAllowSafeCommands: z.boolean().optional(),
  protectSensitiveReads: z.boolean().optional(),
  blockDangerousCommands: z.boolean().optional(),
  autoClassify: AutoClassifySettingsPatchSchema.optional()
})

const deniedReadPathsField = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((value) => !/[\0\r\n]/.test(value), 'Path cannot contain control characters.')
  )
  .max(64)

const allowedDomainsField = z.array(z.string().trim().min(1).max(253)).max(64)

const mxcToolRoot = z
  .string()
  .max(512)
  .refine((path) => !/[\p{Cc}";<>|?*]/u.test(path), 'Enter a valid Windows installation folder.')
  .transform((path) => path.trim().replaceAll('/', '\\').replace(/\\+$/, ''))
  .refine(
    (path) =>
      /^[a-z]:\\/i.test(path) &&
      path
        .slice(3)
        .split('\\')
        .every((part) => part && !/:|[. ]$/.test(part)) &&
      !/\\bin$/i.test(path),
    'Enter an absolute installation folder such as D:\\Rust\\.rustup, without the bin suffix.'
  )

const MxcToolRootsSchema = z
  .array(mxcToolRoot)
  .max(12, 'You can add up to 12 tool folders.')
  .refine(
    (paths) => new Set(paths.map((path) => path.toLowerCase())).size === paths.length,
    'This tool folder is already listed.'
  )

const macToolBins = z
  .array(
    z
      .string()
      .max(1024)
      .refine(
        (path) =>
          path.startsWith('/') &&
          !/[:\p{Cc}]/u.test(path) &&
          path
            .slice(1)
            .split('/')
            .every((part) => part && part !== '.' && part !== '..')
      )
  )
  .max(12)

const SandboxSettingsSchema = z.strictObject({
  mode: BashSandboxModeSchema.default('auto'),
  failClosed: z.boolean().default(false),
  denyNetwork: z.boolean().default(false),
  networkPolicy: SandboxNetworkPolicySchema.default('deny'),
  allowedDomains: allowedDomainsField.default([]),
  mxcReadGitMetadata: z.boolean().optional(),
  mxcToolRoots: MxcToolRootsSchema.optional(),
  macToolBins: macToolBins.optional(),
  deniedReadPaths: deniedReadPathsField.default([])
})

const SandboxSettingsPatchSchema = z.strictObject({
  mode: BashSandboxModeSchema.optional(),
  failClosed: z.boolean().optional(),
  denyNetwork: z.boolean().optional(),
  networkPolicy: SandboxNetworkPolicySchema.optional(),
  allowedDomains: allowedDomainsField.optional(),
  mxcReadGitMetadata: z.boolean().optional(),
  mxcToolRoots: MxcToolRootsSchema.optional(),
  macToolBins: macToolBins.optional(),
  deniedReadPaths: deniedReadPathsField.optional()
})

const VerificationGateSettingsSchema = z.strictObject({
  enabled: z.boolean().default(true),
  maxUnverifiedNudges: z.int().min(0).max(5).default(2),
  detectAntiCheat: z.boolean().default(true),
  maxAntiCheatBlocks: z.int().min(1).max(5).default(2),
  verifyCitations: z.boolean().default(false),
  requireSpecAudit: z.boolean().default(false),
  stallRepeatThreshold: z.int().min(0).max(10).default(2),
  detectOscillation: z.boolean().default(true),
  readDriftThreshold: z.int().min(0).max(30).default(7)
})

const VerificationGateSettingsPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  maxUnverifiedNudges: z.int().min(0).max(5).optional(),
  detectAntiCheat: z.boolean().optional(),
  maxAntiCheatBlocks: z.int().min(1).max(5).optional(),
  verifyCitations: z.boolean().optional(),
  requireSpecAudit: z.boolean().optional(),
  stallRepeatThreshold: z.int().min(0).max(10).optional(),
  detectOscillation: z.boolean().optional(),
  readDriftThreshold: z.int().min(0).max(30).optional()
})

const ReasoningSandwichSettingsSchema = z.strictObject({
  enabled: z.boolean().default(false),
  planningEffort: ThinkingSelectionSchema.default('high'),
  implementationEffort: ThinkingSelectionSchema.default('low'),
  verificationEffort: ThinkingSelectionSchema.default('high'),
  planningSteps: z.int().min(1).max(5).default(1),
  escalationEffort: ThinkingSelectionSchema.default('medium'),
  escalateAfterVerifyFailures: z.int().min(0).max(5).default(2),
  allowBudgetMode: z.boolean().default(false)
})

const ReasoningSandwichSettingsPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  planningEffort: ThinkingSelectionSchema.optional(),
  implementationEffort: ThinkingSelectionSchema.optional(),
  verificationEffort: ThinkingSelectionSchema.optional(),
  planningSteps: z.int().min(1).max(5).optional(),
  escalationEffort: ThinkingSelectionSchema.optional(),
  escalateAfterVerifyFailures: z.int().min(0).max(5).optional(),
  allowBudgetMode: z.boolean().optional()
})

const specCriticModelField = z.string().trim().min(1).max(512).nullable()

const SpecCriticSettingsSchema = z.strictObject({
  enabled: z.boolean().default(false),
  model: specCriticModelField.default(null),
  thinkingEffort: ThinkingSelectionSchema.default('low'),
  preferDiff: z.boolean().default(true),
  criticTimeoutSeconds: z.int().min(5).max(120).default(25)
})

const SpecCriticSettingsPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  model: specCriticModelField.optional(),
  thinkingEffort: ThinkingSelectionSchema.optional(),
  preferDiff: z.boolean().optional(),
  criticTimeoutSeconds: z.int().min(5).max(120).optional()
})

const HarnessSettingsSchema = z.strictObject({
  localContextSnapshot: z.boolean().default(true),
  editFeedback: z.boolean().default(true),
  verificationGate: VerificationGateSettingsSchema.prefault({}),
  reasoningSandwich: ReasoningSandwichSettingsSchema.prefault({}),
  specCritic: SpecCriticSettingsSchema.prefault({})
})

const McpPolicySettingsSchema = z.strictObject({
  includeOnline: z.boolean().default(true),
  defaultTimeoutSeconds: z.int().min(5).max(120).default(30),
  catalogTtlSeconds: z.int().min(0).max(300).default(60)
})

const McpPolicySettingsPatchSchema = z.strictObject({
  includeOnline: z.boolean().optional(),
  defaultTimeoutSeconds: z.int().min(5).max(120).optional(),
  catalogTtlSeconds: z.int().min(0).max(300).optional()
})

const HookRuleSchema = z
  .strictObject({
    id: z.uuid(),
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean(),
    tool: z
      .string()
      .trim()
      .regex(/^(?:\*|[a-zA-Z][a-zA-Z0-9_.-]{0,127})$/),
    projectId: z.string().min(1).max(512).nullable(),
    field: z.enum(['always', 'file_path', 'command']),
    contains: z.string().max(256),
    action: z.enum(['ask', 'block']),
    reason: z.string().trim().max(256)
  })
  .refine((rule) => rule.field === 'always' || rule.contains.trim().length > 0, {
    message: 'Enter text to match or select Any input.'
  })

const role = z.strictObject({
  id: z.uuid(),
  model: z.string().trim().min(1).max(512).nullable().optional(),
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().min(1).max(2000)
})
const workerStarts = z.int().min(1).max(500)
const workerSteps = z.int().min(2).max(MAX_SUBAGENT_STEPS)
const workerSeconds = z.int().min(5).max(MAX_SUBAGENT_TIMEOUT_SECONDS)
const AgentResearchSchema = z
  .strictObject({
    workerTokens: z.int().min(0).max(2000000).default(0),
    consecutiveFailures: z.int().min(0).max(6).default(0),
    enabled: z.boolean().default(true),
    limitWorkerStarts: z.boolean().default(DEFAULT_AGENT_SETTINGS.research.limitWorkerStarts),
    tasks: workerStarts.default(DEFAULT_AGENT_SETTINGS.research.tasks),
    limitCoderSteps: z.boolean().default(DEFAULT_AGENT_SETTINGS.research.limitCoderSteps),
    limitReaderSteps: z.boolean().optional(),
    steps: workerSteps.default(DEFAULT_AGENT_SETTINGS.research.steps),
    limitWorkerTime: z.boolean().optional(),
    timeout: workerSeconds.default(DEFAULT_AGENT_SETTINGS.research.timeout),
    allowFork: z.boolean().default(true),
    roles: z.array(role).max(20).default([]),
    selected: z.uuid().nullable().default(null)
  })
  .transform((research) => ({
    ...research,
    // Older preferences saved numbers without switches. Preserve customized ceilings.
    limitReaderSteps:
      research.limitReaderSteps ?? research.steps !== DEFAULT_AGENT_SETTINGS.research.steps,
    limitWorkerTime:
      research.limitWorkerTime ?? research.timeout !== DEFAULT_AGENT_SETTINGS.research.timeout
  }))

const AgentResearchPatchSchema = z.strictObject({
  workerTokens: z.int().min(0).max(2000000).optional(),
  consecutiveFailures: z.int().min(0).max(6).optional(),
  enabled: z.boolean().optional(),
  limitWorkerStarts: z.boolean().optional(),
  tasks: workerStarts.optional(),
  limitCoderSteps: z.boolean().optional(),
  limitReaderSteps: z.boolean().optional(),
  steps: workerSteps.optional(),
  limitWorkerTime: z.boolean().optional(),
  timeout: workerSeconds.optional(),
  allowFork: z.boolean().optional(),
  roles: z.array(role).max(20).optional(),
  selected: z.uuid().nullable().optional()
})

const AgentSettingsSchema = z
  .strictObject({
    defaultSandboxMode: SandboxModeSchema.default('workspace-write'),
    defaultApprovalMode: ApprovalModeSchema.default('ask'),
    toolAccess: z.enum(['default', 'read-only', 'none']).default('default'),
    codeMode: CodeModeSettingSchema.default('hybrid'),
    delegateTask: z.boolean().default(DEFAULT_AGENT_SETTINGS.delegateTask),
    permissions: AgentPermissionsSchema.prefault({}),
    sandbox: SandboxSettingsSchema.prefault({}),
    harness: HarnessSettingsSchema.prefault({}),
    mcp: McpPolicySettingsSchema.prefault({}),
    promptPreset: PromptPresetSchema.default('standard'),
    appendSystemPrompt: z.string().trim().max(4_000).default(''),
    bashTimeoutSeconds: z.int().min(5).max(600).default(120),
    excludeTools: z
      .array(ExcludableToolNameSchema)
      .max(EXCLUDABLE_TOOL_NAMES.length)
      .refine((items) => new Set(items).size === items.length, 'Duplicate excluded tool.')
      .default([]),
    hooks: z.array(HookRuleSchema).max(100).default([]),
    maxSteps: z.int().min(0).max(500).default(0),
    maxMinutes: z.int().min(0).max(1440).default(0),
    maxTools: z.int().min(0).max(1000).default(0),
    research: AgentResearchSchema.prefault({})
  })
  .refine(
    ({ hooks, research }) =>
      new Set(hooks.map((hook) => hook.id)).size === hooks.length &&
      new Set(research.roles.map((item) => item.id)).size === research.roles.length &&
      (research.selected === null || research.roles.some((item) => item.id === research.selected)),
    { message: 'Check for duplicate rules or a missing research profile.' }
  )

type AgentSettings = z.output<typeof AgentSettingsSchema>

function effectiveCodeMode(
  settings: Pick<AgentSettings, 'toolAccess' | 'codeMode'>
): CodeModeLoadout {
  return settings.toolAccess === 'default' ? settings.codeMode : 'off'
}
type AutoClassifyRules = z.output<typeof AutoClassifyRulesSchema>
type AutoClassifySettings = z.output<typeof AutoClassifySettingsSchema>
type HookRule = z.output<typeof HookRuleSchema>
type ResearchRole = z.output<typeof role>
type SandboxSettings = z.output<typeof SandboxSettingsSchema>
type HarnessSettings = z.output<typeof HarnessSettingsSchema>
type McpPolicySettings = z.output<typeof McpPolicySettingsSchema>
type ExcludableToolName = z.output<typeof ExcludableToolNameSchema>
type PromptPresetSetting = z.output<typeof PromptPresetSchema>
type BashSandboxModeSetting = z.output<typeof BashSandboxModeSchema>

const HookInputFieldsSchema = z.object({
  file_path: z.string().optional().catch(undefined),
  path: z.string().optional().catch(undefined),
  command: z.string().optional().catch(undefined)
})

type HookMatchInput = z.output<typeof HookInputFieldsSchema>

/** Match the supplied tool arguments literally. Rules do not resolve paths or parse shell syntax. */
function matchesHook(
  rule: HookRule,
  tool: string,
  input: HookMatchInput,
  projectId: string | null
): boolean {
  if (rule.projectId !== null && rule.projectId !== projectId) return false
  if (rule.tool !== '*' && rule.tool !== tool) return false
  if (rule.field === 'always') return true
  const value = rule.field === 'file_path' ? (input.file_path ?? input.path) : input.command
  return value !== undefined && value.includes(rule.contains)
}

export type {
  AgentSettings,
  AutoClassifyRules,
  AutoClassifySettings,
  BashSandboxModeSetting,
  ExcludableToolName,
  HarnessSettings,
  HookMatchInput,
  HookRule,
  McpPolicySettings,
  PromptPresetSetting,
  ResearchRole,
  SandboxSettings
}
export {
  AgentPermissionsPatchSchema,
  AgentPermissionsSchema,
  AgentResearchPatchSchema,
  AgentResearchSchema,
  AgentSettingsSchema,
  AutoClassifyRulesSchema,
  AutoClassifySettingsPatchSchema,
  AutoClassifySettingsSchema,
  BackgroundModelSchema,
  BashSandboxModeSchema,
  CodeModeSettingSchema,
  effectiveCodeMode,
  EXCLUDABLE_TOOL_NAMES,
  ExcludableToolNameSchema,
  HarnessSettingsSchema,
  HookInputFieldsSchema,
  HookRuleSchema,
  McpPolicySettingsPatchSchema,
  McpPolicySettingsSchema,
  matchesHook,
  MxcToolRootsSchema,
  PromptPresetSchema,
  ReasoningSandwichSettingsPatchSchema,
  ReasoningSandwichSettingsSchema,
  SandboxSettingsPatchSchema,
  SandboxSettingsSchema,
  SpecCriticSettingsPatchSchema,
  SpecCriticSettingsSchema,
  toolGroups,
  VerificationGateSettingsPatchSchema,
  VerificationGateSettingsSchema
}
