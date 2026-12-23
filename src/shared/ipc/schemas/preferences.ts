import { PermissionModeSchema, ThinkingSelectionSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'
import {
  AgentPermissionsSchema,
  AgentResearchSchema,
  AgentSettingsSchema,
  EXCLUDABLE_TOOL_NAMES,
  ExcludableToolNameSchema,
  HookRuleSchema,
  McpPolicySettingsSchema,
  PromptPresetSchema,
  ReasoningSandwichSettingsSchema,
  SandboxSettingsSchema,
  SpecCriticSettingsSchema,
  VerificationGateSettingsSchema
} from './agent-settings'
import { SkillSettingsSchema } from './skill-settings'
import { WorkspaceSettingsSchema } from './workspace-settings'

const CacheRetentionSchema = z.enum(['short', 'long', 'none'])
const ThinkingDepthPreferenceSchema = z.union([z.literal('last'), ThinkingSelectionSchema])

const DesktopNotificationsSchema = z.strictObject({
  finish: z.boolean().default(false),
  error: z.boolean().default(false),
  approval: z.boolean().default(false),
  sound: z.boolean().default(false),
  background: z.boolean().default(true)
})

const DesktopSettingsSchema = z.strictObject({
  autoCompaction: z.enum(['default', '70', '80', '90', 'off']).default('default'),
  generateTitles: z.boolean().default(true),
  titleInstructions: z.string().max(500).default(''),
  titleModel: z.string().trim().min(1).max(512).nullable().default(null),
  titleThinking: z.enum(['none', 'low', 'medium', 'high', 'default']).default('none'),
  compactionModel: z.string().trim().min(1).max(512).nullable().default(null),
  closeToTray: z.boolean().default(true),
  keepAwake: z.boolean().default(false),
  confirmQuit: z.boolean().default(false),
  notifications: DesktopNotificationsSchema.prefault({}),
  defaultThinkingDepth: ThinkingDepthPreferenceSchema.default('last'),
  lastThinkingEffort: ThinkingSelectionSchema.default('default'),
  cacheRetention: CacheRetentionSchema.default('short'),
  runtimeMeter: z.boolean().default(true),
  applicationInputBudgetTokens: z.int().min(4_096).max(2_000_000).nullable().default(null)
})

const PreferencesSchema = z.strictObject({
  desktop: DesktopSettingsSchema,
  skills: SkillSettingsSchema,
  agents: AgentSettingsSchema,
  workspace: WorkspaceSettingsSchema
})

const DesktopSettingsPatchSchema = DesktopSettingsSchema.partial().extend({
  notifications: DesktopNotificationsSchema.partial().optional()
})

const HarnessSettingsPatchSchema = z.strictObject({
  localContextSnapshot: z.boolean().optional(),
  editFeedback: z.boolean().optional(),
  verificationGate: VerificationGateSettingsSchema.partial().optional(),
  reasoningSandwich: ReasoningSandwichSettingsSchema.partial().optional(),
  specCritic: SpecCriticSettingsSchema.partial().optional()
})

const AgentSettingsPatchSchema = z.strictObject({
  defaultPermissionMode: PermissionModeSchema.optional(),
  toolAccess: z.enum(['default', 'read-only', 'none']).optional(),
  permissions: AgentPermissionsSchema.partial().optional(),
  sandbox: SandboxSettingsSchema.partial().optional(),
  harness: HarnessSettingsPatchSchema.optional(),
  mcp: McpPolicySettingsSchema.partial().optional(),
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
  research: AgentResearchSchema.partial().optional()
})

const SkillSettingsPatchSchema = SkillSettingsSchema.partial()
const WorkspaceSettingsPatchSchema = WorkspaceSettingsSchema.partial()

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
type PreferencePatch = z.input<typeof PreferencePatchSchema>
type CacheRetentionSetting = z.output<typeof CacheRetentionSchema>
type ThinkingDepthPreference = z.output<typeof ThinkingDepthPreferenceSchema>
type LegacyPreferencesMigration = z.output<typeof LegacyPreferencesMigrationSchema>

export {
  AgentSettingsPatchSchema,
  CacheRetentionSchema,
  DesktopNotificationsSchema,
  DesktopSettingsPatchSchema,
  DesktopSettingsSchema,
  HarnessSettingsPatchSchema,
  LegacyPreferencesMigrationSchema,
  PreferencePatchSchema,
  PreferencesSchema,
  SkillSettingsPatchSchema,
  ThinkingDepthPreferenceSchema,
  WorkspaceSettingsPatchSchema,
  type CacheRetentionSetting,
  type DesktopSettings,
  type LegacyPreferencesMigration,
  type PreferencePatch,
  type Preferences,
  type ThinkingDepthPreference
}
