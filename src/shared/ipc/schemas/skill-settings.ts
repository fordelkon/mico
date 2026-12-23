import { SkillIdSchema, SkillSourceSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const SkillTrustPolicySchema = z.enum(['reject-only', 'block-unsafe', 'safe-only'])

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

type SkillTrustPolicy = z.output<typeof SkillTrustPolicySchema>
type SkillSettings = z.output<typeof SkillSettingsSchema>

export {
  type SkillSettings,
  SkillSettingsPatchSchema,
  SkillSettingsSchema,
  type SkillTrustPolicy,
  SkillTrustPolicySchema
}
