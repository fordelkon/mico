import { Button } from '@mico/ui'
import type * as React from 'react'
import { SettingsAlert, SettingsRowsSkeleton, SettingsSectionCard } from './settings-shell'
import type { useSystemSettings } from './use-system-settings'

function SystemFeedback({
  state
}: {
  state: ReturnType<typeof useSystemSettings>
}): React.JSX.Element | null {
  if (state.error) {
    return (
      <SettingsAlert
        action={
          !state.data ? (
            <Button ink={false} onClick={state.reload} size="sm" variant="outline">
              Retry
            </Button>
          ) : undefined
        }
      >
        {state.error}
      </SettingsAlert>
    )
  }
  if (state.busy && !state.data) {
    return (
      <SettingsSectionCard aria-label="Loading settings" padded={false}>
        <SettingsRowsSkeleton label="Loading" />
      </SettingsSectionCard>
    )
  }
  if (state.notice) {
    return (
      <SettingsAlert role="status" variant="success">
        {state.notice}
      </SettingsAlert>
    )
  }
  return null
}

type StatListItemOptions = {
  mono?: boolean
}

type StatListItem =
  readonly [string, React.ReactNode] | readonly [string, React.ReactNode, StatListItemOptions?]

function StatList({ items }: { items: readonly StatListItem[] }): React.JSX.Element {
  return (
    <dl className="divide-y divide-border-hairline text-sm">
      {items.map(([label, value, options]) => (
        <div
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 first:pt-0 last:pb-0"
          key={label}
        >
          <dt className="text-[13.5px] text-text-secondary">{label}</dt>
          <dd
            className={
              options?.mono
                ? 'min-w-0 font-mono text-xs text-text-primary wrap-anywhere tabular-nums'
                : 'min-w-0 text-[13px] text-text-primary wrap-anywhere tabular-nums'
            }
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export { StatList, type StatListItem, type StatListItemOptions, SystemFeedback }
