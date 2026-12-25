import { Button } from '@mico/ui'
import { type SectionUpdater, usePreferences } from '@renderer/hooks/use-preferences'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import type * as React from 'react'
import { SettingsAlert, SettingsPageShell, SettingsPageSkeleton } from '../settings-shell'

type PolicyUpdate = (settings: AgentSettings) => Promise<boolean>
type PolicyPatch = (updater: SectionUpdater<'agents'>) => Promise<boolean>

interface PolicyPageProps {
  title: string
  description?: string
  actions?: React.ReactNode
  children: (
    value: AgentSettings,
    update: PolicyUpdate,
    saving: boolean,
    error: string | undefined,
    patch: PolicyPatch
  ) => React.ReactNode
}

function PolicyPage({ title, description, actions, children }: PolicyPageProps): React.JSX.Element {
  const { value, update, patch, saving, error, reload } = usePreferences('agents')

  if (!value && !error) {
    return <SettingsPageSkeleton />
  }

  return (
    <SettingsPageShell actions={actions} description={description} title={title}>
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
        <div aria-busy={saving} className="flex min-w-0 flex-col gap-7">
          {children(value, update, saving, error, patch)}
        </div>
      ) : null}
    </SettingsPageShell>
  )
}

export { PolicyPage, type PolicyPatch, type PolicyUpdate }
