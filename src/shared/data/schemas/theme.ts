import * as z from 'zod'

import { codeThemeIds, themePresetIds } from '../../theme/theme-registry'

const ThemePresetIdSchema = z.enum(themePresetIds)
const CodeThemeIdSchema = z.enum(codeThemeIds)
const ThemePreferencesSchema = z.object({
  appearancePreference: z.enum(['system', 'light', 'dark']),
  codeThemeDark: CodeThemeIdSchema,
  codeThemeLight: CodeThemeIdSchema,
  themePresetDark: ThemePresetIdSchema,
  themePresetLight: ThemePresetIdSchema
})
const ThemeStateSchema = ThemePreferencesSchema.extend({
  activeThemePreset: ThemePresetIdSchema,
  appearance: z.enum(['light', 'dark']),
  shikiThemes: z.object({ dark: z.string(), light: z.string() })
})

type ThemePreferences = z.infer<typeof ThemePreferencesSchema>
type ThemeState = z.infer<typeof ThemeStateSchema>

export {
  CodeThemeIdSchema,
  ThemePreferencesSchema,
  ThemePresetIdSchema,
  ThemeStateSchema,
  type ThemePreferences,
  type ThemeState
}
