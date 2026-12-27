import { stubWindowApi } from '@renderer/test/window-api'
import type { ThemeState } from '@shared/data/schemas/theme'
import type { AppearanceAPI } from '@shared/ipc/contracts'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  connectAppearanceSync,
  getAppearanceSnapshot,
  LAST_APPEARANCE_STORAGE_KEY,
  LAST_THEME_PRESET_STORAGE_KEY,
  preheatAppearance,
  resetAppearanceStoreForTests,
  setAppearancePreference,
  useAppearanceState
} from './appearance-store'

const darkTokyoTheme: ThemeState = {
  activeThemePreset: 'tokyo-night',
  appearance: 'dark',
  appearancePreference: 'dark',
  codeThemeDark: 'auto',
  codeThemeLight: 'auto',
  shikiThemes: { dark: 'github-dark', light: 'github-light' },
  themePresetDark: 'tokyo-night',
  themePresetLight: 'mico-default'
}

const lightDefaultTheme: ThemeState = {
  activeThemePreset: 'mico-default',
  appearance: 'light',
  appearancePreference: 'light',
  codeThemeDark: 'auto',
  codeThemeLight: 'auto',
  shikiThemes: { dark: 'github-dark', light: 'github-light' },
  themePresetDark: 'mico-default',
  themePresetLight: 'mico-default'
}

function createFakeAppearanceApi() {
  let themeListener: ((theme: ThemeState) => void) | undefined
  const detach = vi.fn<() => void>(() => {
    themeListener = undefined
  })
  const getThemeState = vi.fn<AppearanceAPI['getThemeState']>(async () => darkTokyoTheme)
  const onThemeChange = vi.fn<AppearanceAPI['onThemeChange']>((listener) => {
    themeListener = listener
    return detach
  })
  const setPreference = vi.fn<AppearanceAPI['setPreference']>(async (preference) => ({
    ...darkTokyoTheme,
    appearancePreference: preference,
    appearance: preference === 'light' ? 'light' : 'dark'
  }))
  const setThemePreferences = vi.fn<AppearanceAPI['setThemePreferences']>(async (preferences) => ({
    ...darkTokyoTheme,
    ...preferences
  }))
  const api: AppearanceAPI = {
    getThemeState,
    onThemeChange,
    setPreference,
    setThemePreferences
  }

  return {
    api,
    detach,
    getThemeState,
    onThemeChange,
    setPreference,
    setThemePreferences,
    emit(next: ThemeState) {
      themeListener?.(next)
    }
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.localStorage.removeItem(LAST_APPEARANCE_STORAGE_KEY)
  window.localStorage.removeItem(LAST_THEME_PRESET_STORAGE_KEY)
  delete document.documentElement.dataset.appearance
  delete document.documentElement.dataset.themePreset
  document.documentElement.classList.remove('dark')
  resetAppearanceStoreForTests()
})

describe('appearance-store', () => {
  it('user launches the window when appearance preheats before mount, then root theme applies without duplicate IPC reads', async () => {
    const fake = createFakeAppearanceApi()
    stubWindowApi({ appearance: fake.api })

    await preheatAppearance()

    expect(document.documentElement).toHaveAttribute('data-appearance', 'dark')
    expect(document.documentElement).toHaveAttribute('data-theme-preset', 'tokyo-night')
    expect(document.documentElement).toHaveClass('dark')
    expect(fake.api.getThemeState).toHaveBeenCalledTimes(1)
    expect(fake.api.onThemeChange).toHaveBeenCalledTimes(1)

    const hook = renderHook(() => useAppearanceState())
    const disconnect = connectAppearanceSync()

    expect(hook.result.current.appearance).toBe('dark')
    expect(hook.result.current.theme.activeThemePreset).toBe('tokyo-night')
    expect(fake.api.getThemeState).toHaveBeenCalledTimes(1)
    expect(fake.api.onThemeChange).toHaveBeenCalledTimes(1)

    disconnect()
    expect(fake.detach).toHaveBeenCalledTimes(1)
  })

  it('user launches the window when theme hydration stalls, then preheat times out safely and still receives later pushes', async () => {
    vi.useFakeTimers()
    const fake = createFakeAppearanceApi()
    const stalled = Promise.withResolvers<ThemeState>()
    fake.getThemeState.mockReturnValue(stalled.promise)
    stubWindowApi({ appearance: fake.api })

    let resolved = false
    const boot = preheatAppearance(400).then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(400)
    await boot

    expect(resolved).toBe(true)
    expect(document.documentElement).toHaveAttribute('data-appearance', 'light')

    const hook = renderHook(() => useAppearanceState())
    act(() => {
      fake.emit(darkTokyoTheme)
    })

    expect(hook.result.current.appearance).toBe('dark')
    expect(document.documentElement).toHaveAttribute('data-appearance', 'dark')
  })

  it('user saves a theme change when a newer push arrives in flight, then the newer push wins', async () => {
    const fake = createFakeAppearanceApi()
    const pendingSave = Promise.withResolvers<ThemeState>()
    fake.setPreference.mockReturnValue(pendingSave.promise)
    stubWindowApi({ appearance: fake.api })

    const disconnect = connectAppearanceSync()
    const hook = renderHook(() => useAppearanceState())

    const savePromise = setAppearancePreference('dark')
    act(() => {
      fake.emit(lightDefaultTheme)
    })

    await act(async () => {
      pendingSave.resolve(darkTokyoTheme)
      await savePromise
    })

    expect(hook.result.current.appearance).toBe('light')
    expect(document.documentElement).toHaveAttribute('data-appearance', 'light')
    disconnect()
  })

  it('user relaunches the window when appearance and preset were cached locally, then both apply before IPC resolves', () => {
    window.localStorage.setItem(LAST_APPEARANCE_STORAGE_KEY, 'dark')
    window.localStorage.setItem(LAST_THEME_PRESET_STORAGE_KEY, 'tokyo-night')

    resetAppearanceStoreForTests()

    expect(getAppearanceSnapshot().appearance).toBe('dark')
    expect(getAppearanceSnapshot().theme.activeThemePreset).toBe('tokyo-night')
  })
})
