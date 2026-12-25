import {
  SkillCollisionSchema,
  SkillIdSchema,
  SkillLintWarningSchema,
  SkillNameSchema,
  SkillSourceSchema,
  SkillTrustFindingSchema,
  SkillTrustGradeSchema
} from '@mico/coding-agent/contracts'
import * as z from 'zod'

const SkillTrustPolicySchema = z.enum(['reject-only', 'block-unsafe', 'safe-only'])
const SkillWritableSourceSchema = z.enum(['project-agents', 'user-agents'])

const disabledSourcesField = z.array(SkillSourceSchema).max(SkillSourceSchema.options.length)
const skillIdListField = z.array(SkillIdSchema).max(4096)

const SkillSettingsSchema = z.strictObject({
  manualOnly: z.boolean().optional(),
  suggestExtraction: z.boolean().optional(),
  trustPolicy: SkillTrustPolicySchema.default('reject-only'),
  disabledSources: disabledSourcesField.default([]),
  disabledSkills: skillIdListField.default([]),
  favorites: skillIdListField.default([])
})

const SkillSettingsPatchSchema = z.strictObject({
  manualOnly: z.boolean().optional(),
  suggestExtraction: z.boolean().optional(),
  trustPolicy: SkillTrustPolicySchema.optional(),
  disabledSources: disabledSourcesField.optional(),
  disabledSkills: skillIdListField.optional(),
  favorites: skillIdListField.optional()
})

const SkillSourceInfoSchema = z.strictObject({
  source: SkillSourceSchema,
  scope: z.enum(['project', 'user']),
  displayPath: z.string().min(1).max(128),
  exists: z.boolean(),
  skillCount: z.number().int().nonnegative(),
  writable: z.boolean()
})

const SkillSourcesRequestSchema = z.strictObject({
  projectId: z.string().trim().min(1).optional()
})

const SkillSourcesResponseSchema = z.array(SkillSourceInfoSchema).max(16)

const MAX_SKILL_CONTENT_CHARS = 256 * 1024

const SkillValidateRequestSchema = z.strictObject({
  projectId: z.string().trim().min(1),
  name: z.string().trim().max(128),
  content: z.string().max(MAX_SKILL_CONTENT_CHARS),
  excludeSkillId: SkillIdSchema.optional()
})

const SkillValidationResultSchema = z.strictObject({
  valid: z.boolean(),
  normalizedName: SkillNameSchema.optional(),
  parseError: z.string().max(512).optional(),
  safetyError: z.string().max(512).optional(),
  trustGrade: SkillTrustGradeSchema,
  trustFindings: z.array(SkillTrustFindingSchema).max(32),
  lintWarnings: z.array(SkillLintWarningSchema).max(64),
  collisions: z.array(SkillCollisionSchema).max(32),
  bodyLines: z.number().int().nonnegative()
})

const SkillSaveRequestSchema = z.strictObject({
  projectId: z.string().trim().min(1),
  source: SkillWritableSourceSchema,
  name: SkillNameSchema,
  content: z.string().min(1).max(MAX_SKILL_CONTENT_CHARS),
  overwrite: z.boolean().optional(),
  previousContent: z.string().max(MAX_SKILL_CONTENT_CHARS).optional(),
  importToken: z.uuid().optional(),
  copySkillId: SkillIdSchema.optional(),
  previousSkillId: SkillIdSchema.optional()
})

const SkillSaveResultSchema = z.strictObject({
  skillId: SkillIdSchema,
  trustGrade: SkillTrustGradeSchema,
  lintWarnings: z.array(SkillLintWarningSchema).max(64),
  collisions: z.array(SkillCollisionSchema).max(32)
})

const SkillDeleteRequestSchema = z.strictObject({
  projectId: z.string().trim().min(1),
  skillId: SkillIdSchema
})

const SkillOpenFolderRequestSchema = z
  .strictObject({
    projectId: z.string().trim().min(1),
    source: SkillSourceSchema.optional(),
    skillId: SkillIdSchema.optional(),
    createIfMissing: z.boolean().optional()
  })
  .refine(
    (value) => Boolean(value.source) !== Boolean(value.skillId),
    'Specify either a skill source or a skill ID.'
  )

const SkillImportDialogRequestSchema = z.strictObject({
  kind: z.enum(['file', 'folder']).optional(),
  projectId: z.string().trim().min(1)
})

const SkillImportPreviewSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(128),
    content: z.string().max(MAX_SKILL_CONTENT_CHARS),
    body: z.string().max(MAX_SKILL_CONTENT_CHARS),
    importToken: z.uuid().optional(),
    resourceCount: z.number().int().nonnegative().optional(),
    validation: SkillValidationResultSchema
  })
  .nullable()

type SkillTrustPolicy = z.output<typeof SkillTrustPolicySchema>
type SkillSettings = z.output<typeof SkillSettingsSchema>
type SkillWritableSource = z.output<typeof SkillWritableSourceSchema>
type SkillSourceInfo = z.output<typeof SkillSourceInfoSchema>
type SkillSourcesRequest = z.output<typeof SkillSourcesRequestSchema>
type SkillValidateRequest = z.output<typeof SkillValidateRequestSchema>
type SkillValidationResult = z.output<typeof SkillValidationResultSchema>
type SkillSaveRequest = z.output<typeof SkillSaveRequestSchema>
type SkillSaveResult = z.output<typeof SkillSaveResultSchema>
type SkillDeleteRequest = z.output<typeof SkillDeleteRequestSchema>
type SkillOpenFolderRequest = z.output<typeof SkillOpenFolderRequestSchema>
type SkillImportDialogRequest = z.output<typeof SkillImportDialogRequestSchema>
type SkillImportPreview = z.output<typeof SkillImportPreviewSchema>

export {
  MAX_SKILL_CONTENT_CHARS,
  SkillDeleteRequestSchema,
  SkillImportDialogRequestSchema,
  SkillImportPreviewSchema,
  SkillOpenFolderRequestSchema,
  SkillSaveRequestSchema,
  SkillSaveResultSchema,
  SkillSettingsPatchSchema,
  SkillSettingsSchema,
  SkillSourceInfoSchema,
  SkillSourcesRequestSchema,
  SkillSourcesResponseSchema,
  SkillTrustPolicySchema,
  SkillValidateRequestSchema,
  SkillValidationResultSchema,
  SkillWritableSourceSchema,
  type SkillDeleteRequest,
  type SkillImportDialogRequest,
  type SkillImportPreview,
  type SkillOpenFolderRequest,
  type SkillSaveRequest,
  type SkillSaveResult,
  type SkillSettings,
  type SkillSourceInfo,
  type SkillSourcesRequest,
  type SkillTrustPolicy,
  type SkillValidateRequest,
  type SkillValidationResult,
  type SkillWritableSource
}
