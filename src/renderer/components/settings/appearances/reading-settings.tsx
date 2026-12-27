import { Badge, Button, Card, RadioSelect, Toggle } from '@mico/ui'
import { type Appearance, getCodeThemes } from '@shared/theme/theme-registry'
import { ChevronDownIcon, ChevronUpIcon, FileCode2Icon } from 'lucide-react'
import * as React from 'react'

import { useAppearance } from '../../appearance-provider'
import { ChatCodeBlock } from '../../markdown/chat-code-block'
import {
  SettingsRangeSlider,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAlert, SettingsSectionCard } from '../settings-shell'
import { CodeThemeMenu } from './code-theme-menu'
import {
  defaultReading,
  type ReadingPreferences,
  readingCodeFonts,
  readingInterfaceFonts,
  readingLineHeights,
  readingProseMeasures,
  readingWidthLeadingOffsets,
  readingWidths,
  useReadingEditor,
  useReadingPreferences
} from './reading-preferences'

const PREVIEW_CODE = `function label(name: string) {
  const text = name.trim()
  return text || 'Untitled'
}`

const PREVIEW_PROSE_SCALE = {
  narrow: '78%',
  standard: '86%',
  wide: '94%',
  full: '100%'
} as const satisfies Record<ReadingPreferences['width'], string>

const DENSITY_LABELS = {
  compact: 'Compact',
  calm: 'Calm',
  comfortable: 'Comfortable'
} as const satisfies Record<ReadingPreferences['density'], string>

type ReadingPreviewStyle = React.CSSProperties & {
  '--chat-column-max-width': string
  '--chat-prose-measure': string
  '--chat-width-leading-offset': string
  '--chat-reply-size': string
  '--chat-reply-leading': string
  '--chat-reply-font': string
  '--preview-prose-max-width': string
  '--font-family-sans'?: string
  '--font-family-mono'?: string
}

function formatWidthSpec(width: ReadingPreferences['width']): string {
  const prose = readingProseMeasures[width]
  return width === 'full' ? `Full · ${prose}` : `${readingWidths[width]} · ${prose}`
}

function ReadingPreview({
  activeAppearance,
  collapsed: controlledCollapsed,
  editingAppearance,
  onToggleCollapsed
}: {
  activeAppearance: Appearance
  collapsed?: boolean
  editingAppearance: Appearance
  onToggleCollapsed?: () => void
}): React.JSX.Element {
  const preferences = useReadingPreferences()
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = React.useState(false)
  const collapsed = controlledCollapsed ?? uncontrolledCollapsed
  const toggleCollapsed = (): void => {
    if (onToggleCollapsed) {
      onToggleCollapsed()
    } else {
      setUncontrolledCollapsed((value) => !value)
    }
  }
  const previewId = React.useId()
  const { theme } = useAppearance()
  const isEditingOpposite = editingAppearance !== activeAppearance
  const editingPreset =
    editingAppearance === 'light' ? theme.themePresetLight : theme.themePresetDark

  const previewStyle: ReadingPreviewStyle = {
    '--chat-column-max-width': readingWidths[preferences.width],
    '--chat-prose-measure': readingProseMeasures[preferences.width],
    '--chat-width-leading-offset': readingWidthLeadingOffsets[preferences.width],
    '--chat-reply-size': `${preferences.fontSize}px`,
    '--chat-reply-leading': readingLineHeights[preferences.lineHeight],
    '--chat-reply-font': `var(--font-${preferences.replyFont})`,
    '--preview-prose-max-width': PREVIEW_PROSE_SCALE[preferences.width]
  }
  const interfaceFontValue = readingInterfaceFonts[preferences.interfaceFont]
  if (interfaceFontValue) previewStyle['--font-family-sans'] = interfaceFontValue
  const codeFontValue = readingCodeFonts[preferences.codeFont]
  if (codeFontValue) previewStyle['--font-family-mono'] = codeFontValue

  return (
    <SettingsSectionCard
      action={
        <>
          <Badge ink={false} size="sm" variant="secondary">
            {editingAppearance === 'light' ? 'Light preview' : 'Dark preview'}
          </Badge>
          <Button
            aria-controls={previewId}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Show preview' : 'Hide preview'}
            ink={false}
            onClick={toggleCollapsed}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            {collapsed ? <ChevronDownIcon /> : <ChevronUpIcon />}
          </Button>
        </>
      }
      className={collapsed ? 'appearance-settings__preview-collapsed' : undefined}
      surface="plain"
      title="Preview"
    >
      <Card
        className={collapsed ? 'hidden' : 'gap-0 rounded-xl py-0'}
        hidden={collapsed}
        ink={true}
        radius={12}
        shadow="hair"
        stock="card"
      >
        <div className="overflow-hidden rounded-xl">
          <div
            className={
              editingAppearance === 'dark'
                ? 'appearance-settings__preview paper-canvas dark px-4 py-4'
                : 'appearance-settings__preview paper-canvas px-4 py-4'
            }
            data-appearance={editingAppearance}
            data-density={preferences.density}
            data-theme-preset={editingPreset}
            data-theme-scope=""
            hidden={collapsed}
            id={previewId}
            style={previewStyle}
          >
            <div className="mx-auto flex w-full max-w-(--chat-column-max-width,48rem) flex-col gap-(--chat-turn-gap,1.75rem)">
              <div className="appearance-settings__example-prompt flex justify-end">
                <div className="max-w-[90%] rounded-(--radius-message) bg-chat-user px-(--chat-bubble-px,1rem) py-(--chat-bubble-py,0.5625rem) text-[length:clamp(0.875rem,calc(var(--chat-reply-size,15.5px)*0.96),1.125rem)] leading-[1.6] text-chat-user-foreground">
                  Check edge cases in{' '}
                  <code className="rounded-xs border border-border-hairline bg-inline-code px-[0.34em] py-[0.08em] font-mono text-[0.875em]">
                    label
                  </code>{' '}
                  and tidy up workspace names.
                </div>
              </div>

              <div className="flex min-w-0 flex-col gap-2">
                <div className="appearance-settings__example-tool inline-flex max-w-full self-start items-center gap-1.5 rounded-md border border-border-hairline bg-surface-well/75 px-2 py-1 font-mono text-[11px] text-text-tertiary tabular-nums">
                  <FileCode2Icon
                    aria-hidden="true"
                    className="size-3 shrink-0 text-text-secondary"
                  />
                  <span className="truncate text-text-secondary">Read src/utils.ts</span>
                  <span aria-hidden="true">·</span>
                  <span className="shrink-0">12ms</span>
                </div>

                <div
                  className="chat-reply-type text-text-primary **:data-[slot=code-block]:my-2.5 **:data-[slot=code-block]:mb-0"
                  data-reply-font={preferences.replyFont}
                >
                  <div className="mb-1.5 max-w-(--preview-prose-max-width,100%) font-sans text-[1.0625em] leading-[1.32] font-semibold tracking-heading text-text-primary">
                    Workspace naming
                  </div>
                  <p className="max-w-(--preview-prose-max-width,100%)">
                    The{' '}
                    <code className="rounded-xs border border-border-hairline bg-inline-code px-[0.34em] py-[0.08em] font-mono text-[length:var(--md-inline-code-size,0.85em)]">
                      label
                    </code>{' '}
                    function trims names per{' '}
                    <span className="text-(--brand-ink) underline decoration-[color-mix(in_oklab,var(--brand-ink)_42%,transparent)] underline-offset-[0.22em]">
                      naming rules
                    </span>{' '}
                    and uses a fallback for empty names.
                  </p>
                  <p className="mt-1.5 max-w-(--preview-prose-max-width,100%) text-text-secondary">
                    整理工作区名称并处理空值。
                  </p>
                  <ChatCodeBlock
                    code={PREVIEW_CODE}
                    isStreaming={false}
                    key={String(preferences.wrap)}
                    language="ts"
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border-hairline bg-surface-well/50 px-4 py-2 text-xs leading-[1.45] text-text-secondary tabular-nums">
            <span>
              {formatWidthSpec(preferences.width)} · {preferences.fontSize}px ·{' '}
              {DENSITY_LABELS[preferences.density]}
            </span>
          </div>

          {isEditingOpposite ? (
            <div className="border-t border-border-hairline bg-surface-well px-4 py-2 text-xs leading-[1.45] text-text-secondary">
              Previewing {editingAppearance} scheme &amp; code theme while app stays in{' '}
              {activeAppearance} mode.
            </div>
          ) : null}
        </div>
      </Card>
    </SettingsSectionCard>
  )
}

function ReadingSettings({ appearance }: { appearance?: Appearance }): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const {
    appearance: activeAppearance,
    preference: appearancePreference,
    setThemePreferences,
    theme
  } = useAppearance()
  const resolvedActiveAppearance: Appearance =
    appearancePreference === 'system' ? activeAppearance : appearancePreference
  const codeThemeAppearance: Appearance = appearance ?? resolvedActiveAppearance
  const isEditingOpposite = codeThemeAppearance !== resolvedActiveAppearance
  const selectedCodeTheme =
    codeThemeAppearance === 'light' ? theme.codeThemeLight : theme.codeThemeDark

  const selectCodeTheme = (value: string): void => {
    const codeTheme = getCodeThemes(codeThemeAppearance).find((id) => id === value) ?? 'auto'
    void setThemePreferences({
      appearancePreference: theme.appearancePreference,
      codeThemeDark: codeThemeAppearance === 'dark' ? codeTheme : theme.codeThemeDark,
      codeThemeLight: codeThemeAppearance === 'light' ? codeTheme : theme.codeThemeLight,
      themePresetDark: theme.themePresetDark,
      themePresetLight: theme.themePresetLight
    })
  }

  const isTypographyCustomized =
    preferences.interfaceFont !== defaultReading.interfaceFont ||
    preferences.replyFont !== defaultReading.replyFont ||
    preferences.fontSize !== defaultReading.fontSize ||
    preferences.lineHeight !== defaultReading.lineHeight ||
    preferences.density !== defaultReading.density ||
    preferences.width !== defaultReading.width

  const isCodeCustomized =
    preferences.codeFont !== defaultReading.codeFont ||
    preferences.lineNumbers !== defaultReading.lineNumbers ||
    preferences.wrap !== defaultReading.wrap ||
    theme.codeThemeLight !== 'auto' ||
    theme.codeThemeDark !== 'auto'

  const resetTypographyDefaults = (): void => {
    save({
      interfaceFont: defaultReading.interfaceFont,
      replyFont: defaultReading.replyFont,
      fontSize: defaultReading.fontSize,
      lineHeight: defaultReading.lineHeight,
      density: defaultReading.density,
      width: defaultReading.width
    })
  }

  const resetCodeDefaults = (): void => {
    save({
      codeFont: defaultReading.codeFont,
      lineNumbers: defaultReading.lineNumbers,
      wrap: defaultReading.wrap
    })
    if (theme.codeThemeLight !== 'auto' || theme.codeThemeDark !== 'auto') {
      void setThemePreferences({
        appearancePreference: theme.appearancePreference,
        codeThemeDark: 'auto',
        codeThemeLight: 'auto',
        themePresetDark: theme.themePresetDark,
        themePresetLight: theme.themePresetLight
      })
    }
  }

  const codeThemeTitle = isEditingOpposite
    ? codeThemeAppearance === 'light'
      ? 'Code theme (Light)'
      : 'Code theme (Dark)'
    : 'Code theme'

  const widthSummary =
    preferences.width === 'full'
      ? `Full column · ${readingProseMeasures[preferences.width]} prose.`
      : `${readingWidths[preferences.width]} column · ${readingProseMeasures[preferences.width]} prose.`

  return (
    <>
      <SettingsSectionCard
        action={
          isTypographyCustomized ? (
            <Button
              ink={false}
              onClick={resetTypographyDefaults}
              size="sm"
              type="button"
              variant="ghost"
            >
              Restore defaults
            </Button>
          ) : undefined
        }
        anchorId="settings-appearance-typography"
        contentClassName={settingsRowListClass}
        padded={false}
        title="Typography & layout"
      >
        <SettingsRow
          htmlFor="reading-interface-font"
          onReset={
            preferences.interfaceFont !== defaultReading.interfaceFont
              ? () => save({ interfaceFont: defaultReading.interfaceFont })
              : undefined
          }
          searchHit="appearance-interface-font"
          title="Interface font"
        >
          <RadioSelect
            align="end"
            aria-label="Interface font"
            id="reading-interface-font"
            ink={false}
            onValueChange={(interfaceFont) => save({ interfaceFont })}
            options={[
              { value: 'default', label: 'System default' },
              { value: 'noto', label: 'Noto Sans SC' }
            ]}
            value={preferences.interfaceFont}
          />
        </SettingsRow>

        <SettingsRow
          help="Adjusts control height and message spacing across the app."
          onReset={
            preferences.density !== defaultReading.density
              ? () => save({ density: defaultReading.density })
              : undefined
          }
          searchHit="appearance-density"
          title="Interface density"
        >
          <SettingsSegmentedControl
            aria-label="Interface density"
            onValueChange={(density) => save({ density })}
            options={[
              { value: 'compact', label: 'Compact' },
              { value: 'calm', label: 'Calm' },
              { value: 'comfortable', label: 'Comfortable' }
            ]}
            value={preferences.density}
          />
        </SettingsRow>

        <SettingsRow
          help={
            <>
              <span className="tabular-nums">{widthSummary}</span> Code blocks and tables expand to
              full column width.
            </>
          }
          onReset={
            preferences.width !== defaultReading.width
              ? () => save({ width: defaultReading.width })
              : undefined
          }
          searchHit="appearance-chat-width"
          title="Chat width"
        >
          <SettingsSegmentedControl
            aria-label="Chat width"
            onValueChange={(width) => save({ width })}
            options={[
              { value: 'narrow', label: 'Narrow' },
              { value: 'standard', label: 'Standard' },
              { value: 'wide', label: 'Wide' },
              { value: 'full', label: 'Full' }
            ]}
            value={preferences.width}
          />
        </SettingsRow>

        <SettingsRow
          help="Applies to assistant prose; headings and controls stay sans."
          onReset={
            preferences.replyFont !== defaultReading.replyFont
              ? () => save({ replyFont: defaultReading.replyFont })
              : undefined
          }
          searchHit="appearance-reply-font"
          title="Reply font"
        >
          <SettingsSegmentedControl
            aria-label="Reply font"
            onValueChange={(replyFont) => save({ replyFont })}
            options={[
              { value: 'serif', label: 'Serif' },
              { value: 'sans', label: 'Sans' }
            ]}
            value={preferences.replyFont}
          />
        </SettingsRow>

        <SettingsRow
          htmlFor="reading-reply-size"
          onReset={
            preferences.fontSize !== defaultReading.fontSize
              ? () => save({ fontSize: defaultReading.fontSize })
              : undefined
          }
          searchHit="appearance-reply-size"
          title="Reply size"
        >
          <SettingsRangeSlider
            aria-label="Reply size"
            aria-valuetext={`${preferences.fontSize} pixels`}
            id="reading-reply-size"
            max={22}
            min={13}
            onValueChange={(fontSize) => save({ fontSize })}
            step={0.5}
            value={preferences.fontSize}
            valueLabel={`${preferences.fontSize} px`}
          />
        </SettingsRow>

        <SettingsRow
          onReset={
            preferences.lineHeight !== defaultReading.lineHeight
              ? () => save({ lineHeight: defaultReading.lineHeight })
              : undefined
          }
          searchHit="appearance-line-spacing"
          title="Line spacing"
        >
          <SettingsSegmentedControl
            aria-label="Line spacing"
            onValueChange={(lineHeight) => save({ lineHeight })}
            options={[
              { value: 'compact', label: 'Tight' },
              { value: 'normal', label: 'Normal' },
              { value: 'loose', label: 'Relaxed' }
            ]}
            value={preferences.lineHeight}
          />
        </SettingsRow>
      </SettingsSectionCard>

      <SettingsSectionCard
        action={
          isCodeCustomized ? (
            <Button ink={false} onClick={resetCodeDefaults} size="sm" type="button" variant="ghost">
              Restore defaults
            </Button>
          ) : undefined
        }
        anchorId="settings-appearance-code"
        contentClassName={settingsRowListClass}
        padded={false}
        title="Code blocks"
      >
        <SettingsRow
          help={
            isEditingOpposite
              ? `Applied when Mico is in ${codeThemeAppearance} mode.`
              : `Syntax palette for ${codeThemeAppearance} mode.`
          }
          htmlFor="reading-code-theme"
          onReset={selectedCodeTheme !== 'auto' ? () => selectCodeTheme('auto') : undefined}
          searchHit="appearance-code-theme"
          title={codeThemeTitle}
        >
          <CodeThemeMenu
            appearance={codeThemeAppearance}
            codeThemes={getCodeThemes(codeThemeAppearance)}
            id="reading-code-theme"
            onValueChange={selectCodeTheme}
            value={selectedCodeTheme}
          />
        </SettingsRow>

        <SettingsRow
          help="Unavailable fonts fall back to system monospace."
          htmlFor="reading-code-font"
          onReset={
            preferences.codeFont !== defaultReading.codeFont
              ? () => save({ codeFont: defaultReading.codeFont })
              : undefined
          }
          searchHit="appearance-code-font"
          title="Code font"
        >
          <RadioSelect
            align="end"
            aria-label="Code font"
            id="reading-code-font"
            ink={false}
            onValueChange={(codeFont) => save({ codeFont })}
            options={[
              { value: 'jetbrains', label: 'JetBrains Mono' },
              { value: 'system', label: 'System monospace' },
              { value: 'menlo', label: 'Menlo' },
              { value: 'consolas', label: 'Consolas' }
            ]}
            value={preferences.codeFont}
          />
        </SettingsRow>

        <SettingsRow
          htmlFor="reading-line-numbers"
          onReset={
            preferences.lineNumbers !== defaultReading.lineNumbers
              ? () => save({ lineNumbers: defaultReading.lineNumbers })
              : undefined
          }
          searchHit="appearance-line-numbers"
          title="Line numbers"
        >
          <Toggle
            aria-label="Line numbers"
            checked={preferences.lineNumbers}
            id="reading-line-numbers"
            ink={false}
            onCheckedChange={(lineNumbers) => save({ lineNumbers })}
          />
        </SettingsRow>

        <SettingsRow
          help="You can still toggle wrapping on individual code blocks."
          htmlFor="reading-wrap-lines"
          onReset={
            preferences.wrap !== defaultReading.wrap
              ? () => save({ wrap: defaultReading.wrap })
              : undefined
          }
          searchHit="appearance-wrap-lines"
          title="Wrap long lines"
        >
          <Toggle
            aria-label="Wrap long lines"
            checked={preferences.wrap}
            id="reading-wrap-lines"
            ink={false}
            onCheckedChange={(wrap) => save({ wrap })}
          />
        </SettingsRow>
      </SettingsSectionCard>

      {error ? <SettingsAlert>{error}</SettingsAlert> : null}
    </>
  )
}

export { ReadingPreview, ReadingSettings }
