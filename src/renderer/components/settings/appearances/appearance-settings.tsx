import { RadioCardItem, RadioGroup } from '@mico/ui'
import {
  type Appearance,
  getThemePresets,
  isThemePresetId,
  resolvePresetPreviewPalette,
  type ThemePreset
} from '@shared/theme/theme-registry'
import { Check, Monitor, Moon, Sun } from 'lucide-react'
import * as React from 'react'

import { useAppearance } from '../../appearance-provider'
import { SettingsSegmentedControl } from '../settings-controls'
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { ReadingPreview, ReadingSettings } from './reading-settings'
import './appearance-settings.css'

const modeLabels = { dark: 'Dark theme', light: 'Light theme' } as const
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
  const palette = resolvePresetPreviewPalette(preset, appearance)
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

const ThemePreferenceSection = React.memo(function ThemePreferenceSection(): React.JSX.Element {
  const { preference, setPreference } = useAppearance()
  const keyboardNavPendingRef = React.useRef(false)

  return (
    <SettingsSectionCard
      anchorId="settings-appearance-theme"
      className="appearance-settings__panel"
      headingId="theme-heading"
      surface="plain"
      title="Theme"
    >
      <RadioGroup
        aria-label="Theme preference"
        className="appearance-settings__theme-cards"
        data-settings-hit="appearance-theme"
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
            className="appearance-settings__theme-card rounded-xl"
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
            <span className="appearance-settings__theme-label w-full min-w-0 px-0.5">
              <Icon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-text-secondary transition-colors duration-150 motion-reduce:transition-none"
              />
              <span className="truncate">{label}</span>
            </span>
          </RadioCardItem>
        ))}
      </RadioGroup>
    </SettingsSectionCard>
  )
})

const AppearanceSection = React.memo(function AppearanceSection({
  appearance,
  onSelectAppearance
}: {
  appearance: Appearance
  onSelectAppearance: (next: Appearance) => void
}): React.JSX.Element {
  const { setThemePreferences, theme } = useAppearance()
  const keyboardNavPendingRef = React.useRef(false)
  const presets = getThemePresets(appearance)
  const selectedPreset = appearance === 'light' ? theme.themePresetLight : theme.themePresetDark

  const selectPreset = (presetId: (typeof presets)[number]['id']): void => {
    void setThemePreferences({
      appearancePreference: theme.appearancePreference,
      codeThemeDark: theme.codeThemeDark,
      codeThemeLight: theme.codeThemeLight,
      themePresetDark: appearance === 'dark' ? presetId : theme.themePresetDark,
      themePresetLight: appearance === 'light' ? presetId : theme.themePresetLight
    })
  }

  return (
    <SettingsSectionCard
      action={
        <SettingsSegmentedControl
          aria-label="Edit scheme for mode"
          onValueChange={onSelectAppearance}
          options={[
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' }
          ]}
          value={appearance}
        />
      }
      anchorId="settings-appearance-presets"
      className="appearance-settings__panel"
      description="Choose color schemes separately for light and dark mode."
      headingId={`${appearance}-theme-heading`}
      surface="plain"
      title={modeLabels[appearance]}
    >
      <RadioGroup
        aria-label={`${appearance} themes`}
        className="appearance-settings__cards"
        data-settings-hit="appearance-presets"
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
            className="appearance-settings__preset-card rounded-xl"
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
            <span className="appearance-settings__preset-label flex w-full min-w-0 items-center justify-between gap-1.5 px-0.5 text-[13px] font-medium text-text-primary">
              <span className="truncate">{preset.label}</span>
              <Check
                aria-hidden="true"
                className="appearance-settings__preset-check size-3.5 shrink-0"
              />
            </span>
          </RadioCardItem>
        ))}
      </RadioGroup>
    </SettingsSectionCard>
  )
})

function AppearanceSettings(): React.JSX.Element {
  const { appearance, preference, error } = useAppearance()
  const resolvedAppearance: Appearance = preference === 'system' ? appearance : preference
  const [previewCollapsed, setPreviewCollapsed] = React.useState(false)
  const [editingOverride, setEditingOverride] = React.useState<{
    base: Appearance
    target: Appearance
  } | null>(null)
  const editingAppearance =
    editingOverride && editingOverride.base === resolvedAppearance
      ? editingOverride.target
      : resolvedAppearance

  const handleSelectAppearance = React.useCallback(
    (target: Appearance): void => {
      setEditingOverride({ base: resolvedAppearance, target })
    },
    [resolvedAppearance]
  )
  const handleTogglePreviewCollapsed = React.useCallback((): void => {
    setPreviewCollapsed((value) => !value)
  }, [])

  return (
    <SettingsPageShell
      contentClassName="min-w-0"
      description="Preview themes, text, spacing and code styles."
      maxWidthClassName="max-w-5xl"
      title="Appearance"
    >
      {error ? <SettingsAlert variant="destructive">{error}</SettingsAlert> : null}
      <div className="appearance-settings__workspace">
        <div
          className="appearance-settings__layout"
          data-preview-collapsed={previewCollapsed ? 'true' : undefined}
        >
          <div className="appearance-settings__controls">
            <ThemePreferenceSection />
            <AppearanceSection
              appearance={editingAppearance}
              onSelectAppearance={handleSelectAppearance}
            />
            <ReadingSettings appearance={editingAppearance} />
          </div>
          <aside aria-label="Live appearance preview" className="appearance-settings__preview-pane">
            <ReadingPreview
              activeAppearance={resolvedAppearance}
              collapsed={previewCollapsed}
              editingAppearance={editingAppearance}
              onToggleCollapsed={handleTogglePreviewCollapsed}
            />
          </aside>
        </div>
      </div>
    </SettingsPageShell>
  )
}

export { AppearanceSettings }
