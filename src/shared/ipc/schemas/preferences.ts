import * as z from 'zod'
import { AgentSettingsSchema } from './agent-settings'
import { SkillSettingsSchema } from './skill-settings'
import { WorkspaceSettingsSchema } from './workspace-settings'

const DesktopSettingsSchema = z.strictObject({
  generateTitles: z.boolean().default(true),
  titleInstructions: z.string().max(500).default(''),
  titleModel: z.string().max(512).nullable().default(null),
  closeToTray: z.boolean().default(true),
  keepAwake: z.boolean().default(false),
  confirmQuit: z.boolean().default(false),
  notifications: z
    .strictObject({
      finish: z.boolean().default(false),
      error: z.boolean().default(false),
      approval: z.boolean().default(false),
      sound: z.boolean().default(false),
      background: z.boolean().default(true)
    })
    .prefault({})
})

const PreferencesSchema = z.strictObject({
  desktop: DesktopSettingsSchema,
  skills: SkillSettingsSchema,
  agents: AgentSettingsSchema,
  workspace: WorkspaceSettingsSchema
})
const PreferencePatchSchema = PreferencesSchema.partial().refine(
  (patch) => Object.values(patch).filter((value) => value !== undefined).length === 1
)

type Preferences = z.output<typeof PreferencesSchema>
type DesktopSettings = Preferences['desktop']
export {
  PreferencesSchema,
  PreferencePatchSchema,
  DesktopSettingsSchema,
  type Preferences,
  type DesktopSettings
}
