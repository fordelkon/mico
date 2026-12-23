import { RadioCardItem, RadioGroup } from '@mico/ui'
import {
  type Appearance,
  getCodeThemes,
  getThemePresets,
  isThemePresetId,
  type ThemePreset
} from '@shared/theme/theme-registry'
import { Monitor, Moon, Palette, Sun } from 'lucide-react'
import * as React from 'react'

import { useAppearance } from '../../appearance-provider'
import { SettingsSegmentedControl } from '../settings-controls'
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { CodeThemeMenu } from './code-theme-menu'
import { ReadingSettings } from './reading-settings'
import './appearance-settings.css'

const modeLabels = { dark: 'Dark Mode Theme', light: 'Light Mode Theme' } as const
const appearanceOptions = [
  { icon: Sun, label: 'Light', value: 'light' },
  { icon: Moon, label: 'Dark', value: 'dark' },
  { icon: Monitor, label: 'System', value: 'system' }
] as const

type AppearanceOptionValue = (typeof appearanceOptions)[number]['value']

function isAppearanceOption(value: string): value is AppearanceOptionValue {
  return value === 'light' || value === 'dark' || value === 'system'
}

function MiniatureSheetContent(): React.JSX.Element {
  return (
    <span className="appearance-settings__sheet-layout">
      <span className="appearance-settings__sheet-rail">
        <span className="appearance-settings__sheet-dot" />
        <span className="appearance-settings__sheet-rail-line" />
        <span className="appearance-settings__sheet-rail-line appearance-settings__sheet-rail-line--short" />
      </span>
      <span className="appearance-settings__sheet-page">
        <span className="appearance-settings__sheet-accent" />
        <span className="appearance-settings__sheet-line" />
        <span className="appearance-settings__sheet-line appearance-settings__sheet-line--muted" />
      </span>
    </span>
  )
}

function AppearanceModePreview({ mode }: { mode: AppearanceOptionValue }): React.JSX.Element {
  if (mode === 'system') {
    return (
      <span
        aria-hidden="true"
        className="appearance-settings__theme-preview appearance-settings__theme-preview--system"
        data-appearance="system"
      >
        <span className="appearance-settings__split-half" data-preview-mode="light">
          <MiniatureSheetContent />
        </span>
        <span className="appearance-settings__split-half" data-preview-mode="dark">
          <MiniatureSheetContent />
        </span>
        <span className="appearance-settings__mode-pill">
          <Monitor className="size-3.5" />
        </span>
      </span>
    )
  }

  return (
    <span
      aria-hidden="true"
      className="appearance-settings__theme-preview"
      data-appearance={mode}
      data-preview-mode={mode}
    >
      <MiniatureSheetContent />
    </span>
  )
}

type PresetSheetPalette = {
  canvas: string
  accent: string
  secondary: string
  ink: string
}

function getPresetSheetPalette(preset: ThemePreset, appearance: Appearance): PresetSheetPalette {
  const [
    s0 = 'var(--surface-primary)',
    s1 = 'var(--brand)',
    s2 = 'var(--text-secondary)',
    s3 = 'var(--text-primary)'
  ] = preset.swatches
  if (preset.id === 'mico-default') {
    return appearance === 'dark'
      ? { canvas: s2, accent: s0, secondary: s3, ink: s1 }
      : { canvas: s1, accent: s0, secondary: s3, ink: s2 }
  }
  return { canvas: s0, accent: s1, secondary: s2, ink: s3 }
}

type PresetPreviewStyle = React.CSSProperties & {
  '--preset-canvas': string
  '--preset-accent': string
  '--preset-secondary': string
  '--preset-ink': string
}

function PresetSheetPreview({
  appearance,
  preset
}: {
  appearance: Appearance
  preset: ThemePreset
}): React.JSX.Element {
  const palette = getPresetSheetPalette(preset, appearance)
  const previewStyle: PresetPreviewStyle = {
    '--preset-canvas': palette.canvas,
    '--preset-accent': palette.accent,
    '--preset-secondary': palette.secondary,
    '--preset-ink': palette.ink
  }

  return (
    <span aria-hidden="true" className="appearance-settings__preset-visual" style={previewStyle}>
      <span className="appearance-settings__preset-sheet">
        <span className="appearance-settings__preset-tab" />
        <span className="appearance-settings__preset-lines">
          <span className="appearance-settings__preset-line appearance-settings__preset-line--primary" />
          <span className="appearance-settings__preset-line appearance-settings__preset-line--secondary" />
        </span>
      </span>
      <span className="appearance-settings__swatches">
        {preset.swatches.map((color, swatchIndex) => (
          <i key={`${preset.id}-${swatchIndex}`} style={{ backgroundColor: color }} />
        ))}
      </span>
    </span>
  )
}

const radioNavigationKeys = new Set([
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'End',
  'Home'
])

function ThemePreferenceSection(): React.JSX.Element {
  const { preference, setPreference } = useAppearance()
  const keyboardNavPendingRef = React.useRef(false)

  return (
    <SettingsSectionCard
      className="appearance-settings__panel"
      description="Choose how Mico matches your preferred appearance."
      headingId="theme-heading"
      icon={<Palette />}
      surface="plain"
      title="Theme"
    >
      <RadioGroup
        aria-label="Theme preference"
        className="appearance-settings__theme-cards"
        onKeyDown={(event) => {
          if (radioNavigationKeys.has(event.key)) {
            keyboardNavPendingRef.current = true
          }
        }}
        onPointerDown={() => {
          keyboardNavPendingRef.current = false
        }}
        onValueChange={(nextValue) => {
          keyboardNavPendingRef.current = false
          if (isAppearanceOption(nextValue)) {
            void setPreference(nextValue)
          }
        }}
        value={preference}
      >
        {appearanceOptions.map(({ icon: Icon, label, value }) => (
          <RadioCardItem
            className="appearance-settings__theme-card rounded-xl data-ink-ready:data-[state=unchecked]:hover:border-transparent data-ink-ready:data-[state=unchecked]:hover:bg-transparent"
            ink={true}
            key={value}
            onFocus={() => {
              if (!keyboardNavPendingRef.current) return
              keyboardNavPendingRef.current = false
              if (preference !== value) {
                void setPreference(value)
              }
            }}
            radius={12}
            tabIndex={preference === value ? 0 : -1}
            value={value}
          >
            <AppearanceModePreview mode={value} />
            <span className="flex w-full min-w-0 items-center justify-between gap-2 px-0.5">
              <span className="appearance-settings__theme-label min-w-0">
                <Icon
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-text-secondary transition-colors duration-150 motion-reduce:transition-none"
                />
                <span className="truncate">{label}</span>
              </span>
              {preference === value ? (
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-brand" />
              ) : null}
            </span>
          </RadioCardItem>
        ))}
      </RadioGroup>
    </SettingsSectionCard>
  )
}

function AppearanceSection({
  appearance,
  activeAppearance,
  onSelectAppearance
}: {
  appearance: Appearance
  activeAppearance: Appearance
  onSelectAppearance: (next: Appearance) => void
}): React.JSX.Element {
  const { setThemePreferences, theme } = useAppearance()
  const codeThemeLabelId = React.useId()
  const keyboardNavPendingRef = React.useRef(false)
  const presets = getThemePresets(appearance)
  const selectedPreset = appearance === 'light' ? theme.themePresetLight : theme.themePresetDark
  const selectedCodeTheme = appearance === 'light' ? theme.codeThemeLight : theme.codeThemeDark

  const update = (
    change: Partial<
      Pick<
        typeof theme,
        'codeThemeDark' | 'codeThemeLight' | 'themePresetDark' | 'themePresetLight'
      >
    >
  ): void => {
    void setThemePreferences({
      appearancePreference: theme.appearancePreference,
      codeThemeDark: theme.codeThemeDark,
      codeThemeLight: theme.codeThemeLight,
      themePresetDark: theme.themePresetDark,
      themePresetLight: theme.themePresetLight,
      ...change
    })
  }
  const selectCodeTheme = (value: string): void => {
    const codeTheme = getCodeThemes(appearance).find((id) => id === value) ?? 'auto'
    update(appearance === 'light' ? { codeThemeLight: codeTheme } : { codeThemeDark: codeTheme })
  }
  const selectPreset = (presetId: (typeof presets)[number]['id']): void => {
    update(appearance === 'light' ? { themePresetLight: presetId } : { themePresetDark: presetId })
  }

  return (
    <SettingsSectionCard
      action={
        <div className="flex flex-wrap items-center gap-3">
          <SettingsSegmentedControl
            aria-label="Edit scheme for mode"
            onValueChange={onSelectAppearance}
            options={[
              { value: 'light', label: activeAppearance === 'light' ? 'Light •' : 'Light' },
              { value: 'dark', label: activeAppearance === 'dark' ? 'Dark •' : 'Dark' }
            ]}
            value={appearance}
          />
          <div className="appearance-settings__code-theme">
            <span className="text-xs font-medium text-text-tertiary" id={codeThemeLabelId}>
              Code theme
            </span>
            <CodeThemeMenu
              appearance={appearance}
              codeThemes={getCodeThemes(appearance)}
              labelledBy={codeThemeLabelId}
              onValueChange={selectCodeTheme}
              value={selectedCodeTheme}
            />
          </div>
        </div>
      }
      className="appearance-settings__panel"
      description={
        appearance === activeAppearance
          ? `Select a color scheme for ${appearance} mode.`
          : `Editing ${appearance} mode scheme — applies automatically when ${appearance} mode is active.`
      }
      headingId={`${appearance}-theme-heading`}
      icon={appearance === 'light' ? <Sun /> : <Moon />}
      surface="plain"
      title={modeLabels[appearance]}
    >
      <RadioGroup
        aria-label={`${appearance} themes`}
        className="appearance-settings__cards"
        onKeyDown={(event) => {
          if (radioNavigationKeys.has(event.key)) {
            keyboardNavPendingRef.current = true
          }
        }}
        onPointerDown={() => {
          keyboardNavPendingRef.current = false
        }}
        onValueChange={(nextValue) => {
          keyboardNavPendingRef.current = false
          if (isThemePresetId(nextValue)) {
            selectPreset(nextValue)
          }
        }}
        value={selectedPreset}
      >
        {presets.map((preset) => (
          <RadioCardItem
            className="appearance-settings__preset-card rounded-xl data-ink-ready:data-[state=unchecked]:hover:border-transparent data-ink-ready:data-[state=unchecked]:hover:bg-transparent"
            ink={true}
            key={preset.id}
            onFocus={() => {
              if (!keyboardNavPendingRef.current) return
              keyboardNavPendingRef.current = false
              if (selectedPreset !== preset.id) {
                selectPreset(preset.id)
              }
            }}
            radius={12}
            tabIndex={preset.id === selectedPreset ? 0 : -1}
            value={preset.id}
          >
            <PresetSheetPreview appearance={appearance} preset={preset} />
            <span className="flex w-full min-w-0 items-center justify-between gap-2 px-0.5">
              <span className="appearance-settings__preset-label truncate text-[13px] font-medium text-text-primary">
                {preset.label}
              </span>
              {selectedPreset === preset.id ? (
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-brand" />
              ) : null}
            </span>
          </RadioCardItem>
        ))}
      </RadioGroup>
    </SettingsSectionCard>
  )
}

function AppearanceSettings(): React.JSX.Element {
  const { appearance, preference, error } = useAppearance()
  const resolvedAppearance: Appearance = preference === 'system' ? appearance : preference
  const [editingOverride, setEditingOverride] = React.useState<{
    base: Appearance
    target: Appearance
  } | null>(null)
  const editingAppearance =
    editingOverride && editingOverride.base === resolvedAppearance
      ? editingOverride.target
      : resolvedAppearance

  return (
    <SettingsPageShell
      contentClassName="min-w-0"
      description="Choose your theme, typography and conversation layout."
      icon={<Palette />}
      title="Appearance"
    >
      {error ? <SettingsAlert variant="destructive">{error}</SettingsAlert> : null}
      <ThemePreferenceSection />
      <AppearanceSection
        activeAppearance={resolvedAppearance}
        appearance={editingAppearance}
        onSelectAppearance={(target) => setEditingOverride({ base: resolvedAppearance, target })}
      />
      <ReadingSettings />
    </SettingsPageShell>
  )
}

export { AppearanceSettings }
