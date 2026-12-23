import { Badge, Button } from '@mico/ui'
import { CheckIcon, CopyIcon, FeatherIcon, InfoIcon, ScaleIcon } from 'lucide-react'
import * as React from 'react'
import { SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { StatList, SystemFeedback } from '../system-feedback'
import { useSystemSettings } from '../use-system-settings'

function AboutSettings(): React.JSX.Element {
  const state = useSystemSettings('about')
  const [status, setStatus] = React.useState('')
  const [copied, setCopied] = React.useState(false)
  const resetTimerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => {
    return () => {
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current)
      }
    }
  }, [])

  const data = state.data?.kind === 'about' ? state.data : undefined
  const sandboxLabel =
    data?.bashSandbox === 'seatbelt'
      ? 'macOS Seatbelt'
      : data?.bashSandbox === 'bwrap'
        ? 'Linux Bubblewrap (bwrap)'
        : 'Unavailable'
  const items: readonly (readonly [string, string])[] = data
    ? [
        ['Mico', data.version],
        ['Platform', data.platform],
        ['Bash sandbox', sandboxLabel],
        ['Electron', data.electron],
        ['Chromium', data.chrome],
        ['Node.js', data.node]
      ]
    : []

  async function copy(): Promise<void> {
    if (resetTimerRef.current !== undefined) {
      window.clearTimeout(resetTimerRef.current)
    }
    try {
      await navigator.clipboard.writeText(
        items.map(([name, value]) => `${name} ${value}`).join('\n')
      )
      setCopied(true)
      setStatus('Version information copied.')
      resetTimerRef.current = window.setTimeout(() => {
        setCopied(false)
      }, 2000)
    } catch {
      setCopied(false)
      setStatus(
        'Could not access the clipboard. Select the version information to copy it manually.'
      )
    }
  }

  return (
    <SettingsPageShell
      description="Runtime details and license information for this installation."
      icon={<InfoIcon />}
      title="About"
    >
      <SystemFeedback state={state} />

      <SettingsSectionCard
        aria-label="About Mico"
        contentClassName="flex flex-wrap items-center gap-4 sm:flex-nowrap"
      >
        <div
          aria-hidden="true"
          className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-brand-border bg-brand-surface text-brand"
        >
          <FeatherIcon className="size-5" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-serif text-xl leading-tight font-semibold tracking-heading text-text-primary">
              Mico
            </h2>
            {data ? (
              <Badge className="font-mono tabular-nums" ink={false} size="sm" variant="secondary">
                v{data.version}
              </Badge>
            ) : null}
            <Badge ink={false} size="sm" variant="outline">
              <ScaleIcon />
              AGPL-3.0
            </Badge>
          </div>
          <p className="text-sm leading-relaxed text-text-secondary">
            Desktop workspace for conversations, code and agent tools.
          </p>
          <p className="text-xs text-text-tertiary">
            Licensed under GNU Affero General Public License v3.0
          </p>
        </div>
      </SettingsSectionCard>

      {data ? (
        <SettingsSectionCard
          action={
            <Button
              ink={false}
              onClick={() => void copy()}
              size="sm"
              type="button"
              variant="outline"
            >
              {copied ? <CheckIcon /> : <CopyIcon />}
              {copied ? 'Copied' : 'Copy details'}
            </Button>
          }
          title="Version information"
        >
          <div className="select-text">
            <StatList items={items} />
          </div>
          {status ? (
            <p className="mt-4 text-xs text-text-secondary" role="status">
              {status}
            </p>
          ) : null}
        </SettingsSectionCard>
      ) : null}
    </SettingsPageShell>
  )
}

export { AboutSettings }
