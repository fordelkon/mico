import { Button } from '@mico/ui'
import { sandboxLabel } from '@renderer/lib/permission-modes'
import { CheckIcon, CopyIcon } from 'lucide-react'
import * as React from 'react'
import { useSettingsNavigation } from '../settings-navigation'
import { SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { StatList, type StatListItemOptions, SystemFeedback } from '../system-feedback'
import { useSystemSettings } from '../use-system-settings'

function AboutSettings(): React.JSX.Element {
  const state = useSystemSettings('about')
  const navigate = useSettingsNavigation()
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
  const items: readonly (readonly [string, string, StatListItemOptions?])[] = data
    ? [
        ['Mico', data.version, { mono: true }],
        ['Platform', data.platform, { mono: true }],
        ['Command sandbox', sandboxLabel(data.bashSandbox)],
        ['Electron', data.electron, { mono: true }],
        ['Chromium', data.chrome, { mono: true }],
        ['Node.js', data.node, { mono: true }]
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
      description="Application version, runtime environment, and license details."
      title="About"
    >
      <SystemFeedback state={state} />

      <SettingsSectionCard aria-label="About Mico">
        <div className="space-y-1">
          <h2 className="font-serif text-xl leading-tight font-semibold tracking-heading text-text-primary">
            Mico
          </h2>
          <p className="text-xs text-text-tertiary">Licensed under the MIT License</p>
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
          anchorId="settings-about-version"
          title="Version information"
        >
          <div className="select-text">
            <StatList items={items} />
          </div>
          {data.bashSandbox === 'mxc' ? (
            <p className="mt-3 text-xs text-text-secondary">
              Microsoft MXC supports process isolation with network access blocked. Permissions
              determine when it runs.
            </p>
          ) : null}
          {data.bashSandbox === 'none' && navigate ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border-hairline pt-3">
              <p className="text-xs text-text-secondary">
                Check how commands run without a system sandbox.
              </p>
              <Button
                ink={false}
                onClick={() => navigate('permissions')}
                size="xs"
                type="button"
                variant="outline"
              >
                Review permissions
              </Button>
            </div>
          ) : null}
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
