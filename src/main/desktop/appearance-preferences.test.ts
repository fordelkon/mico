import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IpcChannel } from '@shared/IpcChannel'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { EventSender } from '@main/ipc/define-channel'
import { AppearancePreferences } from './appearance-preferences'

type TestNativeTheme = {
  on: (event: 'updated', listener: () => void) => void
  shouldUseDarkColors: boolean
  themeSource: 'dark' | 'light' | 'system'
}
type PersistedPreferences = Record<string, string>

const onNativeThemeUpdated = vi.fn<(event: 'updated', listener: () => void) => void>()
// SAFETY: jsdom/node lacks Electron's nativeTheme; stubbed at the AppearancePreferences constructor seam.
const nativeTheme: TestNativeTheme = {
  on: onNativeThemeUpdated,
  shouldUseDarkColors: false,
  themeSource: 'system'
}

async function initializeWithPreferences(
  preferences?: PersistedPreferences,
  {
    rawContent,
    windows = []
  }: {
    rawContent?: string
    windows?: readonly { isDestroyed: () => boolean; webContents: EventSender }[]
  } = {}
): Promise<{
  cleanup: () => Promise<void>
  service: AppearancePreferences
}> {
  const userDataPath = await mkdtemp(join(tmpdir(), 'mico-theme-preferences-'))
  const content =
    rawContent ?? (preferences !== undefined ? JSON.stringify(preferences) : undefined)
  if (content !== undefined) {
    await writeFile(join(userDataPath, 'preferences.json'), content, 'utf8')
  }
  const service = new AppearancePreferences({
    getUserDataPath: () => userDataPath,
    getWindows: () => windows,
    nativeTheme
  })
  await service.initialize()

  return { cleanup: () => rm(userDataPath, { force: true, recursive: true }), service }
}

describe('AppearancePreferences', () => {
  beforeEach(() => {
    onNativeThemeUpdated.mockReset()
    nativeTheme.shouldUseDarkColors = true
    nativeTheme.themeSource = 'system'
  })

  it('user changes appearance during a theme save when updates overlap, then both survive restart', async () => {
    const { cleanup, service } = await initializeWithPreferences({})
    try {
      await Promise.all([
        service.setThemePreferences({
          appearancePreference: 'system',
          codeThemeDark: 'github-dark',
          codeThemeLight: 'auto',
          themePresetDark: 'tokyo-night',
          themePresetLight: 'mico-default'
        }),
        service.setAppearancePreference('light')
      ])
      await service.initialize()
      expect(service.getThemeState()).toMatchObject({
        appearance: 'light',
        appearancePreference: 'light',
        codeThemeDark: 'github-dark',
        themePresetDark: 'tokyo-night'
      })
    } finally {
      await cleanup()
    }
  })

  it('user sees migrated Shiki themes when legacy ids persist, then each mode gets one', async () => {
    const { cleanup, service } = await initializeWithPreferences({
      appearancePreference: 'system',
      codeThemeDark: 'github',
      codeThemeLight: 'material',
      themePresetDark: 'tokyo-night',
      themePresetLight: 'material-lighter'
    })

    try {
      expect(service.getThemeState()).toMatchObject({
        activeThemePreset: 'tokyo-night',
        codeThemeDark: 'github-dark',
        codeThemeLight: 'material-theme-lighter',
        shikiThemes: { dark: 'github-dark', light: 'material-theme-lighter' }
      })
    } finally {
      await cleanup()
    }
  })

  it('user gets default preferences when persisted data is invalid, then they apply', async () => {
    const { cleanup, service } = await initializeWithPreferences({
      appearancePreference: 'dark',
      codeThemeDark: 'not-a-theme'
    })

    try {
      expect(service.getThemeState()).toMatchObject({
        activeThemePreset: 'mico-default',
        appearancePreference: 'system',
        codeThemeDark: 'auto',
        codeThemeLight: 'auto'
      })
    } finally {
      await cleanup()
    }
  })

  it('user opens the app when dark preset preferences persist, then the preset canvas color ignores OS light mode', async () => {
    nativeTheme.shouldUseDarkColors = false
    const { cleanup, service } = await initializeWithPreferences({
      appearancePreference: 'dark',
      codeThemeDark: 'auto',
      codeThemeLight: 'auto',
      themePresetDark: 'rose-pine-moon',
      themePresetLight: 'rose-pine-dawn'
    })

    try {
      expect(service.getThemeState().appearance).toBe('dark')
      expect(service.getWindowBackgroundColor()).toBe('#232136')
    } finally {
      await cleanup()
    }
  })

  it('user opens the app when appearance follows system, then the active preset for OS mode determines the window background', async () => {
    const { cleanup, service } = await initializeWithPreferences({
      appearancePreference: 'system',
      codeThemeDark: 'auto',
      codeThemeLight: 'auto',
      themePresetDark: 'nord',
      themePresetLight: 'gruvbox-light'
    })

    try {
      nativeTheme.shouldUseDarkColors = true
      expect(service.getWindowBackgroundColor()).toBe('#2e3440')

      nativeTheme.shouldUseDarkColors = false
      expect(service.getWindowBackgroundColor()).toBe('#fbf1c7')
    } finally {
      await cleanup()
    }
  })

  it('user opens the app when preferences are missing or corrupted, then system default window background applies', async () => {
    const missing = await initializeWithPreferences()
    try {
      nativeTheme.shouldUseDarkColors = true
      expect(missing.service.getWindowBackgroundColor()).toBe('#262624')
      nativeTheme.shouldUseDarkColors = false
      expect(missing.service.getWindowBackgroundColor()).toBe('#faf9f5')
    } finally {
      await missing.cleanup()
    }

    const corrupted = await initializeWithPreferences(undefined, { rawContent: '{invalid-json' })
    try {
      nativeTheme.shouldUseDarkColors = true
      expect(corrupted.service.getWindowBackgroundColor()).toBe('#262624')
    } finally {
      await corrupted.cleanup()
    }
  })

  it('user updates appearance when live and destroyed windows exist, then only live windows receive the theme event', async () => {
    const liveSend = vi.fn<EventSender['send']>()
    const destroyedSend = vi.fn<EventSender['send']>()
    const { cleanup, service } = await initializeWithPreferences(undefined, {
      windows: [
        {
          isDestroyed: () => false,
          webContents: { isDestroyed: () => false, send: liveSend }
        },
        {
          isDestroyed: () => true,
          webContents: { isDestroyed: () => true, send: destroyedSend }
        }
      ]
    })

    try {
      const updated = await service.setAppearancePreference('light')
      expect(updated.appearance).toBe('light')
      expect(liveSend).toHaveBeenCalledWith(IpcChannel.Appearance_ThemeChanged, updated)
      expect(destroyedSend).not.toHaveBeenCalled()
    } finally {
      await cleanup()
    }
  })
})
