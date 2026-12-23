import { SkillIdSchema, SkillSourceSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const SkillTrustPolicySchema = z.enum(['reject-only', 'block-unsafe', 'safe-only'])

const SkillSettingsSchema = z.strictObject({
  manualOnly: z.boolean().optional(),
  suggestExtraction: z.boolean().optional(),
  trustPolicy: SkillTrustPolicySchema.default('reject-only'),
  disabledSources: z.array(SkillSourceSchema).max(SkillSourceSchema.options.length).default([]),
  disabledSkills: z.array(SkillIdSchema).max(4096).default([]),
  favorites: z.array(SkillIdSchema).max(4096).default([])
})

type SkillTrustPolicy = z.output<typeof SkillTrustPolicySchema>
type SkillSettings = z.output<typeof SkillSettingsSchema>
export { SkillSettingsSchema, SkillTrustPolicySchema, type SkillSettings, type SkillTrustPolicy }
