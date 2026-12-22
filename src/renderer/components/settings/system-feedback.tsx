import { Button, Spinner } from '@mico/ui'
import type * as React from 'react'
import { SettingsAlert } from './settings-shell'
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
      <div className="flex justify-center py-12" role="status">
        <Spinner className="size-5 text-text-tertiary" />
        <span className="sr-only">Loading</span>
      </div>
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

function StatList({
  items
}: {
  items: readonly (readonly [string, React.ReactNode])[]
}): React.JSX.Element {
  return (
    <dl className="divide-y divide-border-subtle/70 text-sm">
      {items.map(([label, value]) => (
        <div
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 first:pt-0 last:pb-0"
          key={label}
        >
          <dt className="text-[13.5px] text-text-secondary">{label}</dt>
          <dd className="min-w-0 font-mono text-xs text-text-primary wrap-anywhere tabular-nums">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export { StatList, SystemFeedback }
