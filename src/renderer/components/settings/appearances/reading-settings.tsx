import { Button, RadioSelect, Toggle } from '@mico/ui'
import { type Appearance, getCodeThemes } from '@shared/theme/theme-registry'
import type * as React from 'react'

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
  readingCodeFonts,
  readingInterfaceFonts,
  readingLineHeights,
  readingWidths,
  useReadingEditor
} from './reading-preferences'

const PREVIEW_CODE =
  "export function normalizeProjectName(rawName: string, fallback = 'Untitled workspace'): string {\n" +
  "  const normalized = rawName.trim().replace(/\\s+/g, ' ')\n" +
  '  return normalized.length > 0 ? normalized : fallback\n' +
  '}'

type ReadingPreviewStyle = React.CSSProperties & {
  '--chat-column-max-width': string
  '--chat-reply-size': string
  '--chat-reply-leading': string
  '--chat-reply-font': string
  '--font-family-sans'?: string
  '--font-family-mono'?: string
}

function ReadingSettings({ appearance }: { appearance?: Appearance }): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const {
    appearance: activeAppearance,
    preference: appearancePreference,
    setThemePreferences,
    theme
  } = useAppearance()
  const codeThemeAppearance: Appearance =
    appearance ?? (appearancePreference === 'system' ? activeAppearance : appearancePreference)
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

  const isReadingCustomized =
    preferences.interfaceFont !== defaultReading.interfaceFont ||
    preferences.codeFont !== defaultReading.codeFont ||
    preferences.replyFont !== defaultReading.replyFont ||
    preferences.fontSize !== defaultReading.fontSize ||
    preferences.lineHeight !== defaultReading.lineHeight ||
    preferences.density !== defaultReading.density ||
    preferences.width !== defaultReading.width ||
    preferences.lineNumbers !== defaultReading.lineNumbers ||
    preferences.wrap !== defaultReading.wrap

  const previewStyle: ReadingPreviewStyle = {
    '--chat-column-max-width': readingWidths[preferences.width],
    '--chat-reply-size': `${preferences.fontSize}px`,
    '--chat-reply-leading': readingLineHeights[preferences.lineHeight],
    '--chat-reply-font': `var(--font-${preferences.replyFont})`
  }
  const interfaceFontValue = readingInterfaceFonts[preferences.interfaceFont]
  if (interfaceFontValue) previewStyle['--font-family-sans'] = interfaceFontValue
  const codeFontValue = readingCodeFonts[preferences.codeFont]
  if (codeFontValue) previewStyle['--font-family-mono'] = codeFontValue

  return (
    <>
      <SettingsSectionCard contentClassName="overflow-hidden" padded={false} title="Preview">
        <div
          className="bg-chat-canvas px-4 py-4"
          data-density={preferences.density}
          style={previewStyle}
        >
          <div
            className={`mx-auto flex w-full max-w-(--chat-column-max-width,48rem) flex-col ${
              preferences.density === 'calm'
                ? 'gap-2.5'
                : preferences.density === 'compact'
                  ? 'gap-3.5'
                  : 'gap-5'
            }`}
          >
            <div className="flex justify-end">
              <div
                className={`max-w-[85%] rounded-2xl bg-chat-user text-[13.5px] leading-relaxed text-chat-user-foreground ${
                  preferences.density === 'calm'
                    ? 'px-3 py-1.5'
                    : preferences.density === 'compact'
                      ? 'px-3.5 py-2'
                      : 'px-4 py-2.5'
                }`}
              >
                Can you normalize project names onto a single clean line?
              </div>
            </div>

            <div className="chat-reply-type text-text-primary **:data-[slot=code-block]:mb-0">
              <p>
                This small helper keeps each project name on one line and collapses extra spaces.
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
      </SettingsSectionCard>

      <SettingsSectionCard
        action={
          isReadingCustomized ? (
            <Button ink={false} onClick={() => save(defaultReading)} size="sm" variant="ghost">
              Reset
            </Button>
          ) : undefined
        }
        contentClassName={settingsRowListClass}
        padded={false}
        title="Typography & layout"
      >
        <SettingsRow title="Interface font">
          <RadioSelect
            align="end"
            aria-label="Interface font"
            ink={false}
            onValueChange={(interfaceFont) => save({ interfaceFont })}
            options={[
              { value: 'default', label: 'Mico default' },
              { value: 'system', label: 'System' },
              { value: 'noto', label: 'Noto Sans SC' }
            ]}
            value={preferences.interfaceFont}
          />
        </SettingsRow>

        <SettingsRow
          title="Interface density"
          tooltip="Adjusts control height and spacing across the app."
        >
          <SettingsSegmentedControl
            aria-label="Interface density"
            onValueChange={(density) => save({ density })}
            options={[
              { value: 'calm', label: 'Calm' },
              { value: 'compact', label: 'Compact' },
              { value: 'comfortable', label: 'Comfortable' }
            ]}
            value={preferences.density}
          />
        </SettingsRow>

        <SettingsRow
          title="Chat width"
          tooltip="Sets the maximum width of messages and the composer."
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

        <SettingsRow title="Reply font">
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

        <SettingsRow title="Reply size">
          <SettingsRangeSlider
            aria-label="Reply size"
            aria-valuetext={`${preferences.fontSize} pixels`}
            max={22}
            min={13}
            onValueChange={(fontSize) => save({ fontSize })}
            step={0.5}
            value={preferences.fontSize}
            valueLabel={`${preferences.fontSize} px`}
          />
        </SettingsRow>

        <SettingsRow title="Line spacing">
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
        contentClassName={settingsRowListClass}
        padded={false}
        title="Code blocks"
      >
        <SettingsRow htmlFor="reading-code-theme" title="Code theme">
          <CodeThemeMenu
            appearance={codeThemeAppearance}
            codeThemes={getCodeThemes(codeThemeAppearance)}
            id="reading-code-theme"
            onValueChange={selectCodeTheme}
            value={selectedCodeTheme}
          />
        </SettingsRow>

        <SettingsRow title="Code font" tooltip="Unavailable fonts fall back to system monospace.">
          <RadioSelect
            align="end"
            aria-label="Code font"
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

        <SettingsRow htmlFor="reading-line-numbers" title="Line numbers">
          <Toggle
            aria-label="Line numbers"
            checked={preferences.lineNumbers}
            id="reading-line-numbers"
            ink={false}
            onCheckedChange={(lineNumbers) => save({ lineNumbers })}
          />
        </SettingsRow>

        <SettingsRow
          htmlFor="reading-wrap-lines"
          title="Wrap long lines"
          tooltip="You can still toggle wrapping on individual code blocks."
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

export { ReadingSettings }
