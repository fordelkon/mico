import {
  ApprovalModeSchema,
  PermissionModeSchema,
  SandboxModeSchema,
  ThinkingSelectionSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import {
  AgentPermissionsPatchSchema,
  AgentResearchPatchSchema,
  AgentSettingsSchema,
  CodeModeSettingSchema,
  EXCLUDABLE_TOOL_NAMES,
  ExcludableToolNameSchema,
  HookRuleSchema,
  McpPolicySettingsPatchSchema,
  PromptPresetSchema,
  ReasoningSandwichSettingsPatchSchema,
  SandboxSettingsPatchSchema,
  SpecCriticSettingsPatchSchema,
  VerificationGateSettingsPatchSchema
} from './agent-settings'
import { SkillSettingsPatchSchema, SkillSettingsSchema } from './skill-settings'
import { WorkspaceSettingsPatchSchema, WorkspaceSettingsSchema } from './workspace-settings'

const CacheRetentionSchema = z.enum(['short', 'long', 'none'])
const ThinkingDepthPreferenceSchema = z.union([z.literal('last'), ThinkingSelectionSchema])
const AutoCompactionSchema = z.enum(['default', '70', '80', '90', 'off'])
const TitleThinkingSchema = z.enum(['none', 'low', 'medium', 'high', 'default'])
const OptionalModelRefSchema = z.string().trim().min(1).max(512).nullable()
const InputBudgetCapSchema = z.int().min(4_096).max(2_000_000).nullable()

const DesktopNotificationsSchema = z.strictObject({
  finish: z.boolean().default(false),
  error: z.boolean().default(false),
  approval: z.boolean().default(false),
  sound: z.boolean().default(false),
  background: z.boolean().default(true)
})

const DesktopNotificationsPatchSchema = z.strictObject({
  finish: z.boolean().optional(),
  error: z.boolean().optional(),
  approval: z.boolean().optional(),
  sound: z.boolean().optional(),
  background: z.boolean().optional()
})

const DesktopSettingsSchema = z.strictObject({
  autoCompaction: AutoCompactionSchema.default('default'),
  generateTitles: z.boolean().default(true),
  titleInstructions: z.string().max(500).default(''),
  titleModel: OptionalModelRefSchema.default(null),
  titleThinking: TitleThinkingSchema.default('none'),
  compactionModel: OptionalModelRefSchema.default(null),
  closeToTray: z.boolean().default(true),
  keepAwake: z.boolean().default(false),
  confirmQuit: z.boolean().default(false),
  notifications: DesktopNotificationsSchema.prefault({}),
  defaultThinkingDepth: ThinkingDepthPreferenceSchema.default('last'),
  lastThinkingEffort: ThinkingSelectionSchema.default('default'),
  cacheRetention: CacheRetentionSchema.default('short'),
  runtimeMeter: z.boolean().default(true),
  applicationInputBudgetTokens: InputBudgetCapSchema.default(null)
})

const PreferencesSchema = z.strictObject({
  desktop: DesktopSettingsSchema,
  skills: SkillSettingsSchema,
  agents: AgentSettingsSchema,
  workspace: WorkspaceSettingsSchema
})

const DesktopSettingsPatchSchema = z.strictObject({
  autoCompaction: AutoCompactionSchema.optional(),
  generateTitles: z.boolean().optional(),
  titleInstructions: z.string().max(500).optional(),
  titleModel: OptionalModelRefSchema.optional(),
  titleThinking: TitleThinkingSchema.optional(),
  compactionModel: OptionalModelRefSchema.optional(),
  closeToTray: z.boolean().optional(),
  keepAwake: z.boolean().optional(),
  confirmQuit: z.boolean().optional(),
  notifications: DesktopNotificationsPatchSchema.optional(),
  defaultThinkingDepth: ThinkingDepthPreferenceSchema.optional(),
  lastThinkingEffort: ThinkingSelectionSchema.optional(),
  cacheRetention: CacheRetentionSchema.optional(),
  runtimeMeter: z.boolean().optional(),
  applicationInputBudgetTokens: InputBudgetCapSchema.optional()
})

const HarnessSettingsPatchSchema = z.strictObject({
  localContextSnapshot: z.boolean().optional(),
  editFeedback: z.boolean().optional(),
  verificationGate: VerificationGateSettingsPatchSchema.optional(),
  reasoningSandwich: ReasoningSandwichSettingsPatchSchema.optional(),
  specCritic: SpecCriticSettingsPatchSchema.optional()
})

const AgentSettingsPatchSchema = z.strictObject({
  codeMode: CodeModeSettingSchema.optional(),
  delegateTask: z.boolean().optional(),
  defaultPermissionMode: PermissionModeSchema.optional(),
  defaultSandboxMode: SandboxModeSchema.optional(),
  defaultApprovalMode: ApprovalModeSchema.optional(),
  toolAccess: z.enum(['default', 'read-only', 'none']).optional(),
  permissions: AgentPermissionsPatchSchema.optional(),
  sandbox: SandboxSettingsPatchSchema.optional(),
  harness: HarnessSettingsPatchSchema.optional(),
  mcp: McpPolicySettingsPatchSchema.optional(),
  promptPreset: PromptPresetSchema.optional(),
  appendSystemPrompt: z.string().trim().max(4_000).optional(),
  bashTimeoutSeconds: z.int().min(5).max(600).optional(),
  excludeTools: z
    .array(ExcludableToolNameSchema)
    .max(EXCLUDABLE_TOOL_NAMES.length)
    .refine((items) => new Set(items).size === items.length, 'Duplicate excluded tool.')
    .optional(),
  hooks: z.array(HookRuleSchema).max(100).optional(),
  maxSteps: z.int().min(0).max(500).optional(),
  maxMinutes: z.int().min(0).max(1440).optional(),
  maxTools: z.int().min(0).max(1000).optional(),
  research: AgentResearchPatchSchema.optional()
})

const PreferencePatchSchema = z
  .strictObject({
    desktop: DesktopSettingsPatchSchema.optional(),
    skills: SkillSettingsPatchSchema.optional(),
    agents: AgentSettingsPatchSchema.optional(),
    workspace: WorkspaceSettingsPatchSchema.optional()
  })
  .refine(
    (patch) => Object.values(patch).filter((value) => value !== undefined).length >= 1,
    'Include at least one preference section to update.'
  )

const LegacyPreferencesMigrationSchema = z.strictObject({
  defaultPermissionMode: PermissionModeSchema.optional(),
  thinkingDepth: ThinkingDepthPreferenceSchema.optional()
})

type Preferences = z.output<typeof PreferencesSchema>
type DesktopSettings = Preferences['desktop']
type PreferencePatch = z.output<typeof PreferencePatchSchema>
type CacheRetentionSetting = z.output<typeof CacheRetentionSchema>
type ThinkingDepthPreference = z.output<typeof ThinkingDepthPreferenceSchema>
type LegacyPreferencesMigration = z.output<typeof LegacyPreferencesMigrationSchema>

export {
  AgentSettingsPatchSchema,
  CacheRetentionSchema,
  type CacheRetentionSetting,
  DesktopNotificationsSchema,
  type DesktopSettings,
  DesktopSettingsPatchSchema,
  DesktopSettingsSchema,
  HarnessSettingsPatchSchema,
  type LegacyPreferencesMigration,
  LegacyPreferencesMigrationSchema,
  type PreferencePatch,
  PreferencePatchSchema,
  type Preferences,
  PreferencesSchema,
  SkillSettingsPatchSchema,
  type ThinkingDepthPreference,
  ThinkingDepthPreferenceSchema,
  WorkspaceSettingsPatchSchema
}
