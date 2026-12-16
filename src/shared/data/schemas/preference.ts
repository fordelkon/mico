import * as z from 'zod'

const AppearanceSchema = z.enum(['light', 'dark'])
const AppearancePreferenceSchema = z.enum(['system', 'light', 'dark'])

type Appearance = z.infer<typeof AppearanceSchema>
type AppearancePreference = z.infer<typeof AppearancePreferenceSchema>

export { AppearancePreferenceSchema, AppearanceSchema, type Appearance, type AppearancePreference }
