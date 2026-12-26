import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  IconTooltipButton
} from '@mico/ui'
import { DownloadIcon, FolderOpenIcon, RefreshCwIcon } from 'lucide-react'
import type * as React from 'react'
import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { StatList, SystemFeedback } from '../system-feedback'
import { useSystemSettings } from '../use-system-settings'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes.toLocaleString()} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function DataSettings(): React.JSX.Element {
  const state = useSystemSettings('storage')
  const data = state.data?.kind === 'storage' ? state.data : undefined

  const totalBytes = data
    ? data.sessionBytes +
      data.providerBytes +
      data.memoryBytes +
      data.catalogBytes +
      data.cacheBytes
    : 0

  return (
    <SettingsPageShell
      actions={
        <Button
          disabled={state.busy}
          ink={false}
          onClick={() => void state.run({ action: 'open-folder' }, 'Data folder opened.')}
          size="sm"
          variant="outline"
        >
          <FolderOpenIcon />
          Open folder
        </Button>
      }
      description="Review local storage usage, export conversation backups, and clear caches."
      title="Data"
    >
      <SystemFeedback state={state} />
      {data ? (
        <>
          <SettingsSectionCard
            action={
              <IconTooltipButton
                className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                disabled={state.busy}
                icon={<RefreshCwIcon />}
                ink={false}
                label="Refresh storage"
                onClick={state.reload}
                size="icon-sm"
                variant="ghost"
              />
            }
            anchorId="settings-data-storage"
            title="Local storage"
          >
            <StatList
              items={[
                [
                  data.sessions > 0
                    ? `Conversations (${data.sessions.toLocaleString()})`
                    : 'Conversations',
                  formatBytes(data.sessionBytes)
                ],
                ['Providers', formatBytes(data.providerBytes)],
                ['Memory', formatBytes(data.memoryBytes)],
                ['Search index', formatBytes(data.catalogBytes)],
                ['Web cache', formatBytes(data.cacheBytes)],
                ['Total', formatBytes(totalBytes)]
              ]}
            />
          </SettingsSectionCard>

          <SettingsSectionCard
            anchorId="settings-data-backups"
            contentClassName={settingsRowListClass}
            padded={false}
            title="Backups & cache"
          >
            <SettingsRow
              help={
                data.sessions
                  ? 'Save an unencrypted backup of your conversations and history to a local folder.'
                  : 'No conversations to back up yet. Start a chat to create a backup.'
              }
              title="Conversation backup"
            >
              <Button
                disabled={state.busy || !data.sessions}
                ink={false}
                onClick={() =>
                  void state.run({ action: 'export-sessions' }, 'Conversation backup saved.')
                }
                size="sm"
                variant="outline"
              >
                <DownloadIcon />
                Back up chats
              </Button>
            </SettingsRow>

            <SettingsRow
              help={
                data.cacheBytes
                  ? 'Clear cached web resources. Your conversations and settings stay on this device.'
                  : 'The web cache is empty.'
              }
              title="Web cache"
            >
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    disabled={state.busy || !data.cacheBytes}
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    Clear cache
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Clear web cache?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Mico may need to download web resources again the next time you use them.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel ink={false}>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      ink={false}
                      onClick={() =>
                        void state.run({ action: 'clear-cache' }, 'Web cache cleared.')
                      }
                      variant="destructive"
                    >
                      Clear cache
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </SettingsRow>
          </SettingsSectionCard>
        </>
      ) : null}
    </SettingsPageShell>
  )
}

export { DataSettings }
