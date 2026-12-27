import type { ThemePreferences, ThemeState } from '@shared/data/schemas/theme'
import type { AppearanceAPI } from '@shared/ipc/contracts'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AppearanceProvider } from '../../appearance-provider'
import { AppearanceSettings } from './appearance-settings'
import { readingCodeFonts, stripLegacyReadingHostKeys } from './reading-preferences'

const initialTheme: ThemeState = {
  activeThemePreset: 'mico-default',
  appearance: 'dark',
  appearancePreference: 'system',
  codeThemeDark: 'auto',
  codeThemeLight: 'auto',
  shikiThemes: { dark: 'github-dark', light: 'github-light' },
  themePresetDark: 'mico-default',
  themePresetLight: 'mico-default'
}

const appearanceApi = {
  getThemeState: vi.fn<AppearanceAPI['getThemeState']>(),
  onThemeChange: vi.fn<AppearanceAPI['onThemeChange']>(() => () => undefined),
  setPreference: vi.fn<AppearanceAPI['setPreference']>(),
  setThemePreferences: vi.fn<AppearanceAPI['setThemePreferences']>()
}

function renderAppearanceSettings(): void {
  render(
    <AppearanceProvider>
      <AppearanceSettings />
    </AppearanceProvider>
  )
}

describe('AppearanceSettings', () => {
  it('user hides the preview when space is tight, then can restore the same theme', async () => {
    const user = userEvent.setup()
    renderAppearanceSettings()
    await user.click(await screen.findByRole('button', { name: 'Hide preview' }))
    const toggle = screen.getByRole('button', { name: 'Show preview' })
    const example = document.getElementById(toggle.getAttribute('aria-controls') ?? '')
    expect(example).not.toBeVisible()
    await user.click(toggle)
    expect(example).toBeVisible()
    expect(appearanceApi.setPreference).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    appearanceApi.getThemeState.mockReset()
    appearanceApi.getThemeState.mockResolvedValue(initialTheme)
    appearanceApi.onThemeChange.mockClear()
    appearanceApi.setPreference.mockReset()
    appearanceApi.setPreference.mockImplementation(async (preference) => ({
      ...initialTheme,
      appearancePreference: preference,
      appearance: preference === 'system' ? 'dark' : preference
    }))
    appearanceApi.setThemePreferences.mockReset()
    appearanceApi.setThemePreferences.mockImplementation(
      async (preferences: ThemePreferences): Promise<ThemeState> => ({
        ...initialTheme,
        ...preferences,
        activeThemePreset: preferences.themePresetDark
      })
    )
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { appearance: appearanceApi }
    })
  })

  it('user sees the document root update when a preset saves, then attributes match', async () => {
    const user = userEvent.setup()
    renderAppearanceSettings()

    await screen.findByRole('radio', { name: 'Tokyo Night' })
    await user.click(screen.getByRole('radio', { name: 'Tokyo Night' }))

    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-theme-preset', 'tokyo-night')
      expect(document.documentElement).toHaveAttribute('data-appearance', 'dark')
    })
  })

  it('user receives a theme update when the initial read is delayed, then the newer theme stays visible', async () => {
    const pending = Promise.withResolvers<ThemeState>()
    appearanceApi.getThemeState.mockReturnValueOnce(pending.promise)
    renderAppearanceSettings()
    const notify = appearanceApi.onThemeChange.mock.calls.at(-1)?.[0]
    if (!notify) throw new Error('Theme changes must be subscribed before reading.')
    act(() => notify({ ...initialTheme, appearance: 'light', appearancePreference: 'light' }))
    await act(async () => {
      pending.resolve(initialTheme)
      await pending.promise
    })
    expect(document.documentElement).toHaveAttribute('data-appearance', 'light')
    expect(screen.getByRole('radio', { name: 'Light' })).toHaveAttribute('aria-checked', 'true')
  })

  it('user changes appearance when saving fails, then the committed theme remains selected', async () => {
    const user = userEvent.setup()
    appearanceApi.setPreference.mockRejectedValueOnce(new Error('Storage unavailable'))
    renderAppearanceSettings()
    await screen.findByRole('heading', { name: 'Dark theme' })
    await user.click(screen.getByRole('radio', { name: 'Light' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save appearance settings')
    expect(screen.getByRole('radio', { name: 'System' })).toHaveAttribute('aria-checked', 'true')
    expect(document.documentElement).toHaveAttribute('data-appearance', 'dark')
  })

  it('user sees the Dark card selected when picked, then the preference is persisted', async () => {
    const user = userEvent.setup()
    renderAppearanceSettings()

    const darkTheme = await screen.findByRole('radio', { name: 'Dark' })
    await user.click(darkTheme)

    expect(appearanceApi.setPreference).toHaveBeenCalledWith('dark')
    expect(darkTheme).toHaveAttribute('aria-checked', 'true')
  })

  it('user sees one mode theme when preference is system, then the other is absent', async () => {
    renderAppearanceSettings()

    expect(await screen.findByRole('heading', { name: 'Dark theme' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Light theme' })).not.toBeInTheDocument()
  })

  it('user navigates theme radios with arrow keys when focused, then roving tabindex and selection update', async () => {
    const user = userEvent.setup()
    renderAppearanceSettings()

    const systemRadio = await screen.findByRole('radio', { name: 'System' })
    const lightRadio = screen.getByRole('radio', { name: 'Light' })
    const darkRadio = screen.getByRole('radio', { name: 'Dark' })

    expect(systemRadio).toHaveAttribute('tabindex', '0')
    expect(lightRadio).toHaveAttribute('tabindex', '-1')
    expect(darkRadio).toHaveAttribute('tabindex', '-1')

    systemRadio.focus()
    await user.keyboard('{ArrowRight}')

    expect(lightRadio).toHaveFocus()
    expect(appearanceApi.setPreference).toHaveBeenCalledWith('light')
    expect(screen.getByRole('button', { name: 'Code theme' })).toBeVisible()
    expect(screen.queryByRole('main')).not.toBeInTheDocument()
  })

  it('user switches scheme mode to opposite appearance when viewing Appearance, then preview badge and code theme label clarify the edited mode', async () => {
    const user = userEvent.setup()
    renderAppearanceSettings()

    await screen.findByRole('heading', { name: 'Dark theme' })
    expect(screen.getByText('Dark preview')).toBeVisible()

    const densityGroup = screen.getByRole('group', { name: 'Interface density' })
    const densityButtons = Array.from(densityGroup.querySelectorAll('button')).map(
      (button) => button.textContent
    )
    expect(densityButtons).toEqual(['Compact', 'Calm', 'Comfortable'])

    const modeGroup = screen.getByRole('group', { name: 'Edit scheme for mode' })
    const lightSchemeButton = Array.from(modeGroup.querySelectorAll('button')).find(
      (button) => button.textContent === 'Light'
    )
    if (!lightSchemeButton) throw new Error('Expected Light scheme button')
    await user.click(lightSchemeButton)

    expect(screen.getByText('Light preview')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Code theme (Light)' })).toBeVisible()
    const previewContainer = document.querySelector('.appearance-settings__preview')
    expect(previewContainer).toHaveAttribute('data-appearance', 'light')
    expect(previewContainer).toHaveAttribute('data-theme-preset', 'mico-default')
    expect(previewContainer).not.toHaveClass('dark')
  })

  it('user resets Code blocks when both typography and code settings are customized, then typography stays and code resets', async () => {
    const user = userEvent.setup()
    renderAppearanceSettings()

    await screen.findByRole('heading', { name: 'Dark theme' })
    expect(screen.queryByText(/检查/)).not.toBeInTheDocument()

    const replyFontGroup = screen.getByRole('group', { name: 'Reply font' })
    const sansButton = Array.from(replyFontGroup.querySelectorAll('button')).find(
      (button) => button.textContent === 'Sans'
    )
    if (!sansButton) throw new Error('Expected Sans reply font button')
    await user.click(sansButton)

    const lineNumbers = screen.getByRole('switch', { name: 'Line numbers' })
    await user.click(lineNumbers)
    expect(lineNumbers).toHaveAttribute('aria-checked', 'false')

    const restoreButtons = screen.getAllByRole('button', { name: 'Restore defaults' })
    expect(restoreButtons).toHaveLength(2)

    await user.click(restoreButtons[1])
    expect(lineNumbers).toHaveAttribute('aria-checked', 'true')
    expect(sansButton).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))
    expect(sansButton).toHaveAttribute('aria-pressed', 'false')
  })

  it('user updates chat width when customizing layout, then preview readout and collapse state stay synced', async () => {
    const user = userEvent.setup()
    renderAppearanceSettings()

    await screen.findByRole('heading', { name: 'Dark theme' })
    const previewContainer = document.querySelector('.appearance-settings__preview')
    expect(previewContainer).toHaveAttribute('data-theme-scope', '')
    expect(previewContainer).toHaveClass('paper-canvas')
    expect(screen.getByText('48rem · 66ch · 15.5px · Calm')).toBeVisible()
    expect(screen.getByText('整理工作区名称并处理空值。')).toBeVisible()
    expect(screen.queryByText(/检查/)).not.toBeInTheDocument()

    const widthGroup = screen.getByRole('group', { name: 'Chat width' })
    const wideButton = Array.from(widthGroup.querySelectorAll('button')).find(
      (button) => button.textContent === 'Wide'
    )
    if (!wideButton) throw new Error('Expected Wide chat width button')
    await user.click(wideButton)

    expect(screen.getByText('64rem · 76ch · 15.5px · Calm')).toBeVisible()
    expect(screen.getByText(/64rem column · 76ch prose\./)).toBeVisible()

    // Reply size label associates with slider via htmlFor/id.
    await user.click(screen.getByText('Reply size'))
    expect(screen.getByRole('slider', { name: 'Reply size' })).toHaveFocus()

    // Interface font exposes only System default and Noto Sans SC (no placebo System).
    await user.click(screen.getByRole('button', { name: 'Interface font' }))
    expect(screen.getByRole('menuitemradio', { name: 'System default' })).toBeVisible()
    expect(screen.getByRole('menuitemradio', { name: 'Noto Sans SC' })).toBeVisible()
    expect(screen.queryByRole('menuitemradio', { name: 'System' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    // Collapsing preview marks the layout so desktop controls reclaim width.
    await user.click(screen.getByRole('button', { name: 'Hide preview' }))
    const layout = document.querySelector('.appearance-settings__layout')
    expect(layout).toHaveAttribute('data-preview-collapsed', 'true')

    // Restore chat width to default to keep shared localStorage clean for subsequent tests.
    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))

    // Code font stacks retain CJK fallbacks across non-JetBrains choices.
    expect(readingCodeFonts.system).toContain('"PingFang SC"')
    expect(readingCodeFonts.menlo).toContain('"Noto Sans SC"')
    expect(readingCodeFonts.consolas).toContain('"Noto Sans SC"')
  })

  it('user loads Appearance when legacy system font is saved, then it migrates to System default', async () => {
    window.localStorage.setItem(
      'mico.reading.v1',
      JSON.stringify({ interfaceFont: 'system', density: 'calm' })
    )
    stripLegacyReadingHostKeys()

    renderAppearanceSettings()

    await screen.findByRole('heading', { name: 'Dark theme' })
    expect(screen.getByRole('button', { name: 'Interface font' })).toHaveTextContent(
      'System default'
    )
    expect(screen.queryByRole('button', { name: 'Restore defaults' })).not.toBeInTheDocument()
  })
})
