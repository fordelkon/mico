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
  Badge,
  Button,
  IconTooltipButton
} from '@mico/ui'
import {
  ArchiveIcon,
  DatabaseIcon,
  DownloadIcon,
  FolderOpenIcon,
  HardDriveIcon,
  RefreshCwIcon,
  Trash2Icon
} from 'lucide-react'
import type * as React from 'react'
import { SegmentedBar, type SegmentedBarItem, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { StatList, SystemFeedback } from '../system-feedback'
import { useSystemSettings } from '../use-system-settings'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes.toLocaleString()} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`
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

  const storageSegments: SegmentedBarItem[] = data
    ? [
        {
          id: 'conversations',
          label: 'Conversations',
          value: data.sessionBytes,
          colorVar: 'var(--brand)',
          formattedValue: formatBytes(data.sessionBytes)
        },
        {
          id: 'providers',
          label: 'Providers',
          value: data.providerBytes,
          colorVar: 'var(--ll-sky)',
          formattedValue: formatBytes(data.providerBytes)
        },
        {
          id: 'memory',
          label: 'Memory',
          value: data.memoryBytes,
          colorVar: 'var(--ll-grass)',
          formattedValue: formatBytes(data.memoryBytes)
        },
        {
          id: 'catalog',
          label: 'Search index',
          value: data.catalogBytes,
          colorVar: 'var(--ll-grape)',
          formattedValue: formatBytes(data.catalogBytes)
        },
        {
          id: 'cache',
          label: 'HTTP cache',
          value: data.cacheBytes,
          colorVar: 'var(--ll-tangerine)',
          formattedValue: formatBytes(data.cacheBytes)
        }
      ]
    : []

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
      description="Manage local conversations, stored preferences and cached web content."
      icon={<DatabaseIcon />}
      title="Data"
    >
      <SystemFeedback state={state} />
      {data ? (
        <>
          <SettingsSectionCard
            action={
              <>
                <Badge
                  className="border-border-hairline bg-surface-well font-mono text-[11px] text-text-secondary tabular-nums"
                  ink={false}
                  size="sm"
                  variant="outline"
                >
                  {formatBytes(totalBytes)}
                </Badge>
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
              </>
            }
            contentClassName="space-y-5"
            icon={<HardDriveIcon />}
            title="Local storage"
          >
            <SegmentedBar
              aria-label="Local storage breakdown"
              items={storageSegments}
              total={totalBytes}
            />
            <StatList
              items={[
                [
                  `Conversations (${data.sessions.toLocaleString()}) and tool history`,
                  formatBytes(data.sessionBytes)
                ],
                ['Provider database (providers.db)', formatBytes(data.providerBytes)],
                ['Memory database (memory.db)', formatBytes(data.memoryBytes)],
                ['Search index (catalog.db)', formatBytes(data.catalogBytes)],
                ['HTTP cache', formatBytes(data.cacheBytes)]
              ]}
            />
          </SettingsSectionCard>

          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            description="Back up conversation databases or clear cached web resources stored on this device."
            icon={<ArchiveIcon />}
            padded={false}
            title="Maintenance & backups"
          >
            <SettingsRow
              help="Save an unencrypted SQLite snapshot of your conversations, tool activity and session history. Choose a new file in a private folder."
              icon={<DownloadIcon />}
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
              badge={
                data.cacheBytes > 0 ? (
                  <Badge
                    className="font-mono tabular-nums"
                    ink={false}
                    size="sm"
                    variant="secondary"
                  >
                    {formatBytes(data.cacheBytes)}
                  </Badge>
                ) : undefined
              }
              help="Clear downloaded web resources. Your messages and provider settings stay on this device."
              icon={<Trash2Icon />}
              title="HTTP cache"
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
                    <AlertDialogTitle>Clear the HTTP cache?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Mico may need to download web resources again the next time you use them.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel ink={false}>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      ink={false}
                      onClick={() =>
                        void state.run({ action: 'clear-cache' }, 'HTTP cache cleared.')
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
