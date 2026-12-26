import {
  applyThemeToDocument,
  connectAppearanceSync,
  defaultTheme,
  setAppearancePreference,
  setThemePreferences,
  useAppearanceState
} from '@renderer/stores/appearance-store'
import type { Appearance, AppearancePreference } from '@shared/data/schemas/preference'
import type { ThemePreferences, ThemeState } from '@shared/data/schemas/theme'
import * as React from 'react'

type AppearanceContextValue = {
  appearance: Appearance
  preference: AppearancePreference
  theme: ThemeState
  error: string | null
  setPreference: (preference: AppearancePreference) => Promise<void>
  setThemePreferences: (preferences: ThemePreferences) => Promise<void>
}

const AppearanceContext = React.createContext<AppearanceContextValue>({
  appearance: 'light',
  preference: 'system',
  error: null,
  setPreference: async () => undefined,
  setThemePreferences: async () => undefined,
  theme: defaultTheme
})

function AppearanceProvider({ children }: React.PropsWithChildren): React.JSX.Element {
  const { appearance, preference, theme, error } = useAppearanceState()

  React.useEffect(() => connectAppearanceSync(), [])

  // Apply before paint to avoid briefly rendering controls in the previous appearance.
  React.useLayoutEffect(() => {
    applyThemeToDocument(theme, document.documentElement)
  }, [theme])

  const value = React.useMemo<AppearanceContextValue>(
    () => ({
      appearance,
      preference,
      setPreference: setAppearancePreference,
      setThemePreferences,
      theme,
      error
    }),
    [appearance, error, preference, theme]
  )

  return <AppearanceContext value={value}>{children}</AppearanceContext>
}

function useAppearance(): AppearanceContextValue {
  return React.useContext(AppearanceContext)
}

export { AppearanceProvider, useAppearance }
