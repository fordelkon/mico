import {
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Kbd,
  KbdGroup
} from '@mico/ui'
import { Compass, Keyboard, Layers, MessageSquare, Search, X } from 'lucide-react'
import * as React from 'react'

import { useReadingPreferences } from '../appearances/reading-preferences'
import { settingsRowListClass } from '../settings-controls'
import { useSettingsNavigation } from '../settings-main'
import { SettingsRow } from '../settings-row'
import { SettingsPageShell, SettingsSectionCard } from '../settings-shell'

interface ShortcutEntry {
  id: string
  title: string
  help: string
  keys: readonly string[]
  badge?: string
  keywords: string
}

interface ShortcutGroup {
  id: string
  title: string
  description: string
  icon: React.ReactNode
  items: readonly ShortcutEntry[]
}

function ShortcutKeys({ keys }: { keys: readonly string[] }): React.JSX.Element {
  return (
    <KbdGroup className="gap-1.5">
      {keys.map((key, index) => (
        <Kbd
          className="h-6 min-w-6 rounded-md border border-border-default/80 bg-surface-well px-1.5 font-mono text-[11px] font-medium text-text-primary shadow-2xs"
          ink={false}
          key={`${key}-${index}`}
        >
          {key}
        </Kbd>
      ))}
    </KbdGroup>
  )
}

function KeybindingsSettings(): React.JSX.Element {
  const { sendKey, followUp } = useReadingPreferences()
  const navigatePage = useSettingsNavigation()
  const [query, setQuery] = React.useState('')

  const isMac = window.api?.windowControls?.platform === 'darwin'
  const mod = isMac ? '⌘' : 'Ctrl'
  const switchMod = isMac ? '⌘' : 'Alt'

  const groups = React.useMemo<readonly ShortcutGroup[]>(() => {
    const followUpModeLabel = followUp === 'queue' ? 'Queue' : 'Steer'

    return [
      {
        id: 'navigation',
        title: 'Navigation',
        description: 'Move between conversations, search, and workspace preferences.',
        icon: <Compass />,
        items: [
          {
            id: 'new-chat',
            title: 'New chat',
            help: 'Start a fresh conversation in the current workspace.',
            keys: [mod, 'N'],
            keywords: 'new thread conversation create'
          },
          {
            id: 'search-actions',
            title: 'Search threads & actions',
            help: 'Jump to a conversation or open quick workspace commands.',
            keys: [mod, 'K'],
            keywords: 'command palette find search quick jump'
          },
          {
            id: 'open-settings',
            title: 'Open settings',
            help: 'Open or return to Mico preferences.',
            keys: [mod, ','],
            keywords: 'preferences options config'
          },
          {
            id: 'switch-conversation',
            title: 'Switch conversation',
            help: 'Focus a recent conversation by position in the sidebar.',
            keys: [switchMod, '1–9'],
            keywords: 'tab thread jump number sidebar'
          }
        ]
      },
      {
        id: 'composer',
        title: 'Composer',
        description: 'Write prompts, insert context triggers, and control active replies.',
        icon: <MessageSquare />,
        items: [
          {
            id: 'send-message',
            title: 'Send message',
            help: 'Submit the current prompt. Change this binding in Chat settings.',
            keys: sendKey === 'enter' ? ['Enter'] : [mod, '↵'],
            badge: sendKey === 'enter' ? 'Enter' : 'Modified',
            keywords: 'submit prompt return enter chat'
          },
          {
            id: 'insert-newline',
            title: 'Insert new line',
            help: 'Add a line break inside the composer without sending.',
            keys: ['Shift', '↵'],
            keywords: 'newline break multiline composer'
          },
          {
            id: 'follow-up-reply',
            title: 'Follow-up during reply',
            help:
              followUp === 'queue'
                ? 'Queues your message as the next turn while a reply is streaming.'
                : 'Steers the current reply in place while it is still running.',
            keys: [mod, '↵'],
            badge: followUpModeLabel,
            keywords: 'queue steer follow up streaming reply guide'
          },
          {
            id: 'trigger-skills',
            title: 'Trigger skills',
            help: 'Search and invoke an enabled skill directly from the composer.',
            keys: ['$'],
            keywords: 'skills mention dollar trigger'
          },
          {
            id: 'trigger-prompts',
            title: 'Trigger prompts & commands',
            help: 'Insert saved prompt templates or run slash commands.',
            keys: ['/'],
            keywords: 'slash commands prompt templates'
          }
        ]
      },
      {
        id: 'dialogs',
        title: 'Dialogs & focus',
        description: 'Dismiss overlays and reset active search filters.',
        icon: <Layers />,
        items: [
          {
            id: 'dismiss-overlay',
            title: 'Dismiss menu or dialog',
            help: 'Close open menus, popovers, and modal dialogs.',
            keys: ['Esc'],
            keywords: 'escape close cancel popover modal'
          },
          {
            id: 'clear-settings-filter',
            title: 'Clear settings filter',
            help: 'Clear the current filter query when searching inside Settings.',
            keys: ['Esc'],
            keywords: 'escape search reset filter settings'
          }
        ]
      }
    ]
  }, [followUp, mod, sendKey, switchMod])

  const normalizedQuery = query.trim().toLocaleLowerCase()

  const filteredGroups = React.useMemo(() => {
    if (!normalizedQuery) return groups

    return groups.flatMap((group) => {
      const groupMatches = group.title.toLocaleLowerCase().includes(normalizedQuery)
      const items = groupMatches
        ? group.items
        : group.items.filter((item) =>
            [item.title, item.help, item.badge ?? '', item.keys.join(' '), item.keywords].some(
              (field) => field.toLocaleLowerCase().includes(normalizedQuery)
            )
          )

      return items.length > 0 ? [{ ...group, items }] : []
    })
  }, [groups, normalizedQuery])

  const totalCount = React.useMemo(
    () => groups.reduce((acc, group) => acc + group.items.length, 0),
    [groups]
  )
  const visibleCount = React.useMemo(
    () => filteredGroups.reduce((acc, group) => acc + group.items.length, 0),
    [filteredGroups]
  )

  return (
    <SettingsPageShell
      actions={
        <div className="flex items-center gap-2">
          <Badge className="font-normal text-text-secondary" ink={false} variant="secondary">
            Reference
          </Badge>
          <Badge className="font-normal text-text-secondary" ink={false} variant="outline">
            {isMac ? 'macOS' : 'Windows / Linux'}
          </Badge>
        </div>
      }
      description="Read-only shortcut reference. Send and follow-up bindings can be changed in Chat settings."
      icon={<Keyboard />}
      title="Keybindings"
    >
      <InputGroup
        className="h-8 border-border-subtle bg-surface-primary dark:bg-surface-primary"
        ink={false}
      >
        <InputGroupAddon align="inline-start">
          <Search aria-hidden="true" className="text-text-tertiary" />
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Search keyboard shortcuts"
          className="[&::-webkit-search-cancel-button]:appearance-none"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              event.preventDefault()
              setQuery('')
            }
          }}
          placeholder="Search shortcuts, actions, or keys…"
          type="search"
          value={query}
        />
        <InputGroupAddon align="inline-end">
          {query ? (
            <InputGroupButton aria-label="Clear search" onClick={() => setQuery('')} size="icon-xs">
              <X aria-hidden="true" />
            </InputGroupButton>
          ) : (
            <Badge
              className="font-mono text-[11px] font-normal text-text-tertiary tabular-nums"
              ink={false}
              size="sm"
              variant="secondary"
            >
              {totalCount}
            </Badge>
          )}
        </InputGroupAddon>
      </InputGroup>

      {filteredGroups.length > 0 ? (
        <>
          {normalizedQuery ? (
            <p className="px-0.5 text-xs text-text-tertiary" role="status">
              Showing {visibleCount} of {totalCount} shortcuts
            </p>
          ) : null}

          {filteredGroups.map((group) => (
            <SettingsSectionCard
              contentClassName={settingsRowListClass}
              description={group.description}
              icon={group.icon}
              key={group.id}
              padded={false}
              title={group.title}
            >
              {group.items.map((item) => (
                <SettingsRow
                  badge={
                    item.badge ? (
                      <Badge
                        className="font-normal text-text-secondary"
                        ink={false}
                        size="sm"
                        variant="secondary"
                      >
                        {item.badge}
                      </Badge>
                    ) : undefined
                  }
                  help={item.help}
                  key={item.id}
                  title={item.title}
                >
                  {navigatePage && (item.id === 'send-message' || item.id === 'follow-up-reply') ? (
                    <Button
                      ink={false}
                      onClick={() => navigatePage('chat')}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      Change in Chat →
                    </Button>
                  ) : null}
                  <ShortcutKeys keys={item.keys} />
                </SettingsRow>
              ))}
            </SettingsSectionCard>
          ))}
        </>
      ) : (
        <SettingsSectionCard padded={false}>
          <Empty className="rounded-none border-0 bg-transparent py-10" ink={false}>
            <EmptyHeader>
              <EmptyMedia
                className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                ink={false}
                variant="icon"
              >
                <Keyboard aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No matching shortcuts</EmptyTitle>
              <EmptyDescription>
                No shortcuts match “{query.trim()}”. Try searching for an action, category, or key
                like “{mod}” or “Esc”.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button ink={false} onClick={() => setQuery('')} size="sm" variant="outline">
                Clear filter
              </Button>
            </EmptyContent>
          </Empty>
        </SettingsSectionCard>
      )}
    </SettingsPageShell>
  )
}

export { KeybindingsSettings }
