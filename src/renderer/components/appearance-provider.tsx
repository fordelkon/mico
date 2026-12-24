import * as React from 'react'

import type { Appearance, AppearancePreference } from '@shared/data/schemas/preference'
import type { ThemePreferences, ThemeState } from '@shared/data/schemas/theme'

type AppearanceContextValue = {
  appearance: Appearance
  preference: AppearancePreference
  theme: ThemeState
  error: string | null
  setPreference: (preference: AppearancePreference) => Promise<void>
  setThemePreferences: (preferences: ThemePreferences) => Promise<void>
}

const LAST_APPEARANCE_STORAGE_KEY = 'mico:last-appearance'

const defaultTheme: ThemeState = {
  activeThemePreset: 'mico-default',
  appearance: 'light',
  appearancePreference: 'system',
  codeThemeDark: 'auto',
  codeThemeLight: 'auto',
  shikiThemes: { dark: 'github-dark', light: 'github-light' },
  themePresetDark: 'mico-default',
  themePresetLight: 'mico-default'
}

function readInitialAppearance(): Appearance {
  try {
    const stored = window.localStorage?.getItem(LAST_APPEARANCE_STORAGE_KEY)
    if (stored === 'dark' || stored === 'light') return stored
  } catch {
    // Ignore restricted or unavailable storage in sandboxed/test environments.
  }

  try {
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

function persistLastAppearance(appearance: Appearance): void {
  try {
    window.localStorage?.setItem(LAST_APPEARANCE_STORAGE_KEY, appearance)
  } catch {
    // Ignore restricted or unavailable storage.
  }
}

const AppearanceContext = React.createContext<AppearanceContextValue>({
  appearance: 'light',
  preference: 'system',
  error: null,
  setPreference: async () => undefined,
  setThemePreferences: async () => undefined,
  theme: defaultTheme
})

function applyTheme(root: HTMLElement, theme: ThemeState): void {
  root.dataset.appearance = theme.appearance
  root.dataset.themePreset = theme.activeThemePreset
  root.classList.toggle('dark', theme.appearance === 'dark')
  root.style.colorScheme = theme.appearance
}

function AppearanceProvider({ children }: React.PropsWithChildren): React.JSX.Element {
  const [theme, setTheme] = React.useState<ThemeState>(() => ({
    ...defaultTheme,
    appearance: readInitialAppearance()
  }))
  const [error, setError] = React.useState<string | null>(null)
  const revision = React.useRef(0)

  const commitTheme = React.useCallback((nextTheme: ThemeState): void => {
    persistLastAppearance(nextTheme.appearance)
    setTheme(nextTheme)
  }, [])

  // Subscribe before the initial read completes so a concurrent main-process update is not lost.
  React.useEffect(() => {
    let active = true
    const initialRevision = revision.current
    const unsubscribeTheme = window.api.appearance.onThemeChange((nextTheme) => {
      if (!active) return
      revision.current += 1
      commitTheme(nextTheme)
      setError(null)
    })

    void window.api.appearance.getThemeState().then(
      (nextTheme) => {
        if (active && revision.current === initialRevision) commitTheme(nextTheme)
      },
      () => {
        if (active && revision.current === initialRevision)
          setError('Could not load appearance settings.')
      }
    )

    return () => {
      active = false
      revision.current += 1
      unsubscribeTheme()
    }
  }, [commitTheme])

  // Apply before paint to avoid briefly rendering controls in the previous appearance.
  React.useLayoutEffect(() => {
    applyTheme(document.documentElement, theme)
  }, [theme])

  const save = React.useCallback(
    async (commit: () => Promise<ThemeState>): Promise<void> => {
      const atRevision = ++revision.current
      try {
        const nextTheme = await commit()
        if (revision.current !== atRevision) return
        commitTheme(nextTheme)
        setError(null)
      } catch {
        if (revision.current === atRevision)
          setError('Could not save appearance settings. Try again.')
      }
    },
    [commitTheme]
  )
  const setPreference = React.useCallback(
    (nextPreference: AppearancePreference): Promise<void> =>
      save(() => window.api.appearance.setPreference(nextPreference)),
    [save]
  )
  const setThemePreferences = React.useCallback(
    (nextPreferences: ThemePreferences): Promise<void> =>
      save(() => window.api.appearance.setThemePreferences(nextPreferences)),
    [save]
  )

  const value = React.useMemo(
    () => ({
      appearance: theme.appearance,
      preference: theme.appearancePreference,
      setPreference,
      setThemePreferences,
      theme,
      error
    }),
    [setPreference, setThemePreferences, theme, error]
  )

  return <AppearanceContext value={value}>{children}</AppearanceContext>
}

function useAppearance(): AppearanceContextValue {
  return React.useContext(AppearanceContext)
}

export { AppearanceProvider, useAppearance }
