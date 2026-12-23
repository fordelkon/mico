import { Badge, Button, RadioSelect, Toggle } from '@mico/ui'
import { CodeIcon, EyeIcon, TypeIcon } from 'lucide-react'
import type * as React from 'react'

import { ChatCodeBlock } from '../../markdown/chat-code-block'
import {
  SettingsRangeSlider,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAlert, SettingsSectionCard } from '../settings-shell'
import { defaultReading, useReadingEditor } from './reading-preferences'

const widthLabels = {
  narrow: 'Narrow',
  standard: 'Standard',
  wide: 'Wide',
  full: 'Full'
} as const

const densityLabels = {
  compact: 'Compact',
  calm: 'Calm',
  comfortable: 'Comfortable'
} as const

const replyFontLabels = {
  serif: 'Serif',
  sans: 'Sans'
} as const

const previewWidths = {
  narrow: '38rem',
  standard: '48rem',
  wide: '64rem',
  full: '100%'
} as const

const previewLeading = {
  compact: '1.5',
  normal: '1.75',
  loose: '2'
} as const

const previewInterfaceFonts = {
  default: '',
  system: 'system-ui, sans-serif',
  noto: '"Noto Sans SC", system-ui, sans-serif'
} as const

const previewCodeFonts = {
  jetbrains: '',
  system: 'ui-monospace, monospace',
  menlo: 'Menlo, ui-monospace, monospace',
  consolas: 'Consolas, ui-monospace, monospace'
} as const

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

function ReadingSettings(): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()

  const previewStyle: ReadingPreviewStyle = {
    '--chat-column-max-width': previewWidths[preferences.width],
    '--chat-reply-size': `${preferences.fontSize}px`,
    '--chat-reply-leading': previewLeading[preferences.lineHeight],
    '--chat-reply-font': `var(--font-${preferences.replyFont})`
  }
  const interfaceFontValue = previewInterfaceFonts[preferences.interfaceFont]
  if (interfaceFontValue) previewStyle['--font-family-sans'] = interfaceFontValue
  const codeFontValue = previewCodeFonts[preferences.codeFont]
  if (codeFontValue) previewStyle['--font-family-mono'] = codeFontValue

  return (
    <>
      <SettingsSectionCard
        action={
          <Button ink={false} onClick={() => save(defaultReading)} size="sm" variant="ghost">
            Reset reading preferences
          </Button>
        }
        contentClassName={settingsRowListClass}
        icon={<TypeIcon />}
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
          help="Calm uses tight spacing (28 px controls) with restrained ink; Compact (32 px) and Comfortable (36 px) add fuller Looseleaf framing."
          title="Interface density"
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

        <SettingsRow help="Sets the maximum width of messages and the composer." title="Chat width">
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
        icon={<CodeIcon />}
        padded={false}
        title="Code blocks"
      >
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
          help="You can still change wrapping on individual code blocks."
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

      <SettingsSectionCard
        contentClassName="overflow-hidden"
        description="Updates live as you adjust typography, layout, and code block preferences."
        icon={<EyeIcon />}
        padded={false}
        title="Live preview"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-hairline bg-code-header px-4 py-2.5">
          <span className="text-[11px] font-semibold tracking-eyebrow text-text-tertiary uppercase">
            Conversation sample
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              className="font-mono text-[11px] font-normal text-text-secondary tabular-nums"
              ink={false}
              size="sm"
              variant="secondary"
            >
              {preferences.fontSize} px · {widthLabels[preferences.width]} ·{' '}
              {densityLabels[preferences.density]}
            </Badge>
            <Badge
              className="border-border-hairline bg-surface-primary text-[11px] font-normal text-text-secondary"
              ink={false}
              size="sm"
              variant="outline"
            >
              {replyFontLabels[preferences.replyFont]}
            </Badge>
          </div>
        </div>

        <div
          className="bg-chat-canvas px-4 py-5"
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
    </>
  )
}

export { ReadingSettings }
