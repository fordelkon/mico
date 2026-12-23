import { SkillIdSchema, SkillSourceSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const SkillSettingsSchema = z.strictObject({
  manualOnly: z.boolean().optional(),
  suggestExtraction: z.boolean().optional(),
  disabledSources: z.array(SkillSourceSchema).max(SkillSourceSchema.options.length).default([]),
  disabledSkills: z.array(SkillIdSchema).max(4096).default([]),
  favorites: z.array(SkillIdSchema).max(4096).default([])
})

type SkillSettings = z.output<typeof SkillSettingsSchema>
export { SkillSettingsSchema, type SkillSettings }
