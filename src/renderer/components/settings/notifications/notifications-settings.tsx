import { Button, Spinner, Toggle } from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import {
  AlertCircle,
  Bell,
  BellRing,
  CheckCircle2,
  EyeOff,
  ShieldAlert,
  SlidersHorizontal,
  Volume2
} from 'lucide-react'
import type * as React from 'react'

import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'

function NotificationsSettings(): React.JSX.Element {
  const { value, saving, error, update, reload } = usePreferences('desktop')

  const updateNotifications = (patch: Partial<DesktopSettings['notifications']>): void => {
    if (!value) return
    void update({
      ...value,
      notifications: {
        ...value.notifications,
        ...patch
      }
    })
  }

  const anyEventEnabled = Boolean(
    value &&
      (value.notifications.finish || value.notifications.approval || value.notifications.error)
  )

  return (
    <SettingsPageShell
      description="Choose when Mico sends desktop alerts for completed replies, approvals, and errors."
      icon={<Bell />}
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

      {!value && !error ? (
        <div className="flex items-center justify-center gap-2.5 py-12 text-xs text-text-tertiary">
          <Spinner aria-label="Loading notification settings" />
          <span>Loading notification settings…</span>
        </div>
      ) : value ? (
        <>
          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            description="Select which workspace events trigger a desktop alert."
            icon={<BellRing />}
            padded={false}
            title="Events"
          >
            <SettingsRow
              help="Notify when an assistant reply finishes generating."
              htmlFor="notifications-finish"
              icon={<CheckCircle2 />}
              title="Response completed"
            >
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
              help="Notify when a tool call or command is waiting for your approval."
              htmlFor="notifications-approval"
              icon={<ShieldAlert />}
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

            <SettingsRow
              help="Notify when a reply stops due to an error."
              htmlFor="notifications-error"
              icon={<AlertCircle />}
              title="Task failed"
            >
              <Toggle
                aria-label="Task failed"
                checked={value.notifications.error}
                disabled={saving}
                id="notifications-error"
                ink={false}
                onCheckedChange={(nextError) => updateNotifications({ error: nextError })}
              />
            </SettingsRow>
          </SettingsSectionCard>

          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            description="Fine-tune when alerts appear and whether they play a sound."
            icon={<SlidersHorizontal />}
            padded={false}
            title="Delivery"
          >
            <SettingsRow
              help="Skip desktop alerts while the Mico window is focused."
              htmlFor="notifications-background"
              icon={<EyeOff />}
              title="Only notify when inactive"
            >
              <Toggle
                aria-label="Only notify when inactive"
                checked={value.notifications.background}
                disabled={saving || !anyEventEnabled}
                id="notifications-background"
                ink={false}
                onCheckedChange={(background) => updateNotifications({ background })}
              />
            </SettingsRow>

            <SettingsRow
              help="Play the system alert sound alongside desktop notifications."
              htmlFor="notifications-sound"
              icon={<Volume2 />}
              title="Play notification sound"
            >
              <Toggle
                aria-label="Play notification sound"
                checked={value.notifications.sound}
                disabled={saving || !anyEventEnabled}
                id="notifications-sound"
                ink={false}
                onCheckedChange={(sound) => updateNotifications({ sound })}
              />
            </SettingsRow>
          </SettingsSectionCard>

          <SettingsAlert role="note" variant="info">
            Clicking a desktop notification brings Mico to the front. Make sure notifications are
            enabled for Mico in your operating system’s System Settings.
          </SettingsAlert>
        </>
      ) : null}
    </SettingsPageShell>
  )
}

export { NotificationsSettings }
