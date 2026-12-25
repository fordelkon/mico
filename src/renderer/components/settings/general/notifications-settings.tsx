import { Button, Toggle } from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import type * as React from 'react'

import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAlert,
  SettingsPageShell,
  SettingsPageSkeleton,
  SettingsSectionCard
} from '../settings-shell'

function NotificationsSettings(): React.JSX.Element {
  const { value, saving, error, patch, reload } = usePreferences('desktop')

  const updateNotifications = (delta: Partial<DesktopSettings['notifications']>): void => {
    if (!value) return
    void patch({ notifications: delta })
  }

  const anyEventEnabled = Boolean(
    value &&
      (value.notifications.finish || value.notifications.approval || value.notifications.error)
  )

  if (!value && !error) {
    return <SettingsPageSkeleton label="Loading notification settings" />
  }

  return (
    <SettingsPageShell
      description="Choose when Mico alerts you about completed replies, approvals, and errors."
      title="Notifications"
    >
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
        <>
          <SettingsSectionCard
            anchorId="settings-notifications-events"
            contentClassName={settingsRowListClass}
            padded={false}
            title="Events"
          >
            <SettingsRow htmlFor="notifications-finish" title="Response completed">
              <Toggle
                aria-label="Response completed"
                checked={value.notifications.finish}
                disabled={saving}
                id="notifications-finish"
                ink={false}
                onCheckedChange={(finish) => updateNotifications({ finish })}
              />
            </SettingsRow>

            <SettingsRow
              help="Notifies when a tool call or command is waiting for your approval."
              htmlFor="notifications-approval"
              title="Approval required"
            >
              <Toggle
                aria-label="Approval required"
                checked={value.notifications.approval}
                disabled={saving}
                id="notifications-approval"
                ink={false}
                onCheckedChange={(approval) => updateNotifications({ approval })}
              />
            </SettingsRow>

            <SettingsRow htmlFor="notifications-error" title="Reply failed">
              <Toggle
                aria-label="Reply failed"
                checked={value.notifications.error}
                disabled={saving}
                id="notifications-error"
                ink={false}
                onCheckedChange={(nextError) => updateNotifications({ error: nextError })}
              />
            </SettingsRow>
          </SettingsSectionCard>

          <SettingsSectionCard
            anchorId="settings-notifications-delivery"
            contentClassName={anyEventEnabled ? settingsRowListClass : 'px-4 py-3.5'}
            padded={false}
            title="Delivery"
          >
            {anyEventEnabled ? (
              <>
                <SettingsRow
                  help="Skips desktop alerts while the Mico window is focused."
                  htmlFor="notifications-background"
                  title="Only notify when inactive"
                >
                  <Toggle
                    aria-label="Only notify when inactive"
                    checked={value.notifications.background}
                    disabled={saving}
                    id="notifications-background"
                    ink={false}
                    onCheckedChange={(background) => updateNotifications({ background })}
                  />
                </SettingsRow>

                <SettingsRow htmlFor="notifications-sound" title="Play notification sound">
                  <Toggle
                    aria-label="Play notification sound"
                    checked={value.notifications.sound}
                    disabled={saving}
                    id="notifications-sound"
                    ink={false}
                    onCheckedChange={(sound) => updateNotifications({ sound })}
                  />
                </SettingsRow>
              </>
            ) : (
              <p className="text-xs leading-relaxed text-text-tertiary">
                Enable at least one notification event above to configure background delivery and
                sound.
              </p>
            )}
          </SettingsSectionCard>
        </>
      ) : null}
    </SettingsPageShell>
  )
}

export { NotificationsSettings }
