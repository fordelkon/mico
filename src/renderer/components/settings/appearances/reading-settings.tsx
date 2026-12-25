import { Badge, Button, RadioSelect, Toggle } from '@mico/ui'
import { type Appearance, getCodeThemes } from '@shared/theme/theme-registry'
import { FileCode2Icon } from 'lucide-react'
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

const PREVIEW_CODE =
  "export function normalizeProjectName(rawName: string, fallback = 'Untitled workspace'): string {\n" +
  "  const normalized = rawName.trim().replace(/\\s+/g, ' ') // collapse whitespace & guard empty\n" +
  '  return normalized.length > 0 ? normalized : fallback\n' +
  '}'

const WIDTH_SCALE_PERCENTS = {
  narrow: 52,
  standard: 68,
  wide: 86,
  full: 100
} as const satisfies Record<ReadingPreferences['width'], number>

type ReadingPreviewStyle = React.CSSProperties & {
  '--chat-column-max-width': string
  '--chat-prose-measure': string
  '--chat-width-leading-offset': string
  '--chat-reply-size': string
  '--chat-reply-leading': string
  '--chat-reply-font': string
  '--font-family-sans'?: string
  '--font-family-mono'?: string
}

function ChatWidthScale({ width }: { width: ReadingPreferences['width'] }): React.JSX.Element {
  const percent = WIDTH_SCALE_PERCENTS[width]
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-5 w-14 shrink-0 items-center justify-center rounded-md border border-border-hairline bg-surface-well px-1"
      title={`Max column width: ${readingWidths[width]}`}
    >
      <span
        className="h-1.5 rounded-full bg-brand/75 transition-[width] duration-150 ease-ll-out motion-reduce:transition-none"
        style={{ width: `${percent}%` }}
      />
    </span>
  )
}

function ReadingPreview({
  activeAppearance,
  editingAppearance
}: {
  activeAppearance: Appearance
  editingAppearance: Appearance
}): React.JSX.Element {
  const preferences = useReadingPreferences()
  const isEditingOpposite = editingAppearance !== activeAppearance

  const previewStyle: ReadingPreviewStyle = {
    '--chat-column-max-width': readingWidths[preferences.width],
    '--chat-prose-measure': readingProseMeasures[preferences.width],
    '--chat-width-leading-offset': readingWidthLeadingOffsets[preferences.width],
    '--chat-reply-size': `${preferences.fontSize}px`,
    '--chat-reply-leading': readingLineHeights[preferences.lineHeight],
    '--chat-reply-font': `var(--font-${preferences.replyFont})`
  }
  const interfaceFontValue = readingInterfaceFonts[preferences.interfaceFont]
  if (interfaceFontValue) previewStyle['--font-family-sans'] = interfaceFontValue
  const codeFontValue = readingCodeFonts[preferences.codeFont]
  if (codeFontValue) previewStyle['--font-family-mono'] = codeFontValue

  return (
    <SettingsSectionCard
      action={
        <Badge ink={false} size="sm" variant="secondary">
          {editingAppearance === 'light' ? 'Light preview' : 'Dark preview'}
        </Badge>
      }
      contentClassName="overflow-hidden"
      padded={false}
      title="Preview"
    >
      <div
        className="appearance-settings__preview bg-chat-canvas px-4 py-4"
        data-density={preferences.density}
        style={previewStyle}
      >
        <div className="mx-auto flex w-full max-w-(--chat-column-max-width,48rem) flex-col gap-(--chat-turn-gap,1.75rem)">
          <div className="flex justify-end">
            <div className="max-w-[90%] rounded-2xl bg-chat-user px-(--chat-bubble-px,1rem) py-(--chat-bubble-py,0.5625rem) text-[13px] leading-relaxed text-chat-user-foreground">
              检查{' '}
              <code className="rounded bg-inline-code px-1 py-0.5 font-mono text-[0.875em]">
                normalizeProjectName
              </code>{' '}
              的边界条件并整理 workspace 名称
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-2">
            <div className="inline-flex max-w-full self-start items-center gap-1.5 rounded-md border border-border-hairline bg-surface-well/75 px-2 py-1 font-mono text-[11px] text-text-tertiary tabular-nums">
              <FileCode2Icon aria-hidden="true" className="size-3 shrink-0 text-text-secondary" />
              <span className="truncate text-text-secondary">Read src/utils.ts</span>
              <span aria-hidden="true">·</span>
              <span className="shrink-0">12ms</span>
            </div>

            <div
              className="chat-reply-type text-text-primary **:data-[slot=code-block]:my-2.5 **:data-[slot=code-block]:mb-0"
              data-reply-font={preferences.replyFont}
            >
              <p>
                已整理{' '}
                <code className="rounded bg-inline-code px-1 py-0.5 font-mono text-[length:var(--md-inline-code-size,0.85em)]">
                  normalizeProjectName
                </code>
                ，折叠多余空白并在输入为空时回退到默认名称：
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

      {isEditingOpposite ? (
        <div className="border-t border-border-hairline bg-surface-well/60 px-4 py-2 text-[11px] leading-[1.45] text-text-tertiary">
          Editing {editingAppearance} scheme &amp; code theme. Live canvas colors follow active{' '}
          {activeAppearance} mode.
        </div>
      ) : null}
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

  const codeThemeTitle = isEditingOpposite
    ? codeThemeAppearance === 'light'
      ? 'Code theme (Light)'
      : 'Code theme (Dark)'
    : 'Code theme'

  return (
    <>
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
          help="Adjusts control height and message spacing across the app."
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

        <SettingsRow help="Sets the maximum width of messages and the composer." title="Chat width">
          <ChatWidthScale width={preferences.width} />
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
        <SettingsRow
          help={
            isEditingOpposite
              ? `Applied when Mico is in ${codeThemeAppearance} mode.`
              : `Syntax palette for ${codeThemeAppearance} mode.`
          }
          htmlFor="reading-code-theme"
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

        <SettingsRow help="Unavailable fonts fall back to system monospace." title="Code font">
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
          help="You can still toggle wrapping on individual code blocks."
          htmlFor="reading-wrap-lines"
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
