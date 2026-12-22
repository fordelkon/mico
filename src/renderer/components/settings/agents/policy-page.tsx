import { Button, Spinner } from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import type * as React from 'react'
import { SettingsAlert, SettingsPageShell } from '../settings-shell'

type PolicyUpdate = (settings: AgentSettings) => Promise<boolean>

interface PolicyPageProps {
  icon: React.ReactNode
  title: string
  description: string
  actions?: React.ReactNode
  children: (
    value: AgentSettings,
    update: PolicyUpdate,
    saving: boolean,
    error?: string
  ) => React.ReactNode
}

function PolicyPage({
  icon,
  title,
  description,
  actions,
  children
}: PolicyPageProps): React.JSX.Element {
  const { value, update, saving, error, reload } = usePreferences('agents')

  return (
    <SettingsPageShell actions={actions} description={description} icon={icon} title={title}>
      {error ? (
        <SettingsAlert
          action={
            !value ? (
              <Button ink={false} onClick={reload} size="sm" variant="outline">
                Retry
              </Button>
            ) : undefined
          }
        >
          {error}
        </SettingsAlert>
      ) : null}
      {value ? (
        <fieldset aria-busy={saving} className="flex min-w-0 flex-col gap-7" disabled={saving}>
          {children(value, update, saving, error)}
        </fieldset>
      ) : !error ? (
        <div className="flex min-h-40 items-center justify-center" role="status">
          <Spinner className="size-5 text-text-tertiary" />
          <span className="sr-only">Loading settings</span>
        </div>
      ) : null}
    </SettingsPageShell>
  )
}

export { PolicyPage, type PolicyUpdate }
