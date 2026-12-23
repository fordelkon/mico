import { Button, Spinner } from '@mico/ui'
import { type SectionUpdater, usePreferences } from '@renderer/hooks/use-preferences'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import type * as React from 'react'
import { SettingsAlert, SettingsPageShell } from '../settings-shell'

type PolicyUpdate = (settings: AgentSettings) => Promise<boolean>
type PolicyPatch = (updater: SectionUpdater<'agents'>) => Promise<boolean>

interface PolicyPageProps {
  icon: React.ReactNode
  title: string
  description: string
  actions?: React.ReactNode
  children: (
    value: AgentSettings,
    update: PolicyUpdate,
    saving: boolean,
    error: string | undefined,
    patch: PolicyPatch
  ) => React.ReactNode
}

function PolicyPage({
  icon,
  title,
  description,
  actions,
  children
}: PolicyPageProps): React.JSX.Element {
  const { value, update, patch, saving, error, reload } = usePreferences('agents')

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
        <fieldset aria-busy={saving} className="flex min-w-0 flex-col gap-6" disabled={saving}>
          {children(value, update, saving, error, patch)}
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

export { PolicyPage, type PolicyPatch, type PolicyUpdate }
