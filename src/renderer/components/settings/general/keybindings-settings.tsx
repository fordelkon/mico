import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Kbd,
  KbdGroup
} from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import { Search, X } from 'lucide-react'
import * as React from 'react'

import { useReadingPreferences } from '../appearances/reading-preferences'
import { settingsRowListClass } from '../settings-controls'
import { useSettingsNavigation } from '../settings-main'
import { SettingsRow } from '../settings-row'
import { SettingsPageShell, SettingsSectionCard } from '../settings-shell'

interface ShortcutEntry {
  id: string
  title: string
  help?: string
  keys: readonly string[]
  keywords: string
}

interface ShortcutGroup {
  id: string
  title: string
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

  const isMac = isMacPlatform()
  const mod = isMac ? '⌘' : 'Ctrl'
  const altMod = isMac ? '⌥' : 'Alt'
  const switchMod = isMac ? '⌘' : 'Alt'

  const groups = React.useMemo<readonly ShortcutGroup[]>(() => {
    return [
      {
        id: 'navigation',
        title: 'Navigation',
        items: [
          {
            id: 'new-chat',
            title: 'New chat',
            keys: [mod, 'N'],
            keywords: 'new thread conversation create'
          },
          {
            id: 'search-actions',
            title: 'Search threads & actions',
            keys: [mod, 'K'],
            keywords: 'command palette find search quick jump'
          },
          {
            id: 'toggle-sidebar',
            title: 'Toggle sidebar',
            help: 'Show or hide the conversation sidebar.',
            keys: [mod, 'B'],
            keywords: 'sidebar collapse expand rail navigation'
          },
          {
            id: 'toggle-settings',
            title: 'Toggle settings',
            help: 'Open or close Settings from anywhere in the app.',
            keys: [mod, ','],
            keywords: 'open close preferences options config settings'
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
        id: 'workspace-dock',
        title: 'Workspace dock',
        items: [
          {
            id: 'toggle-workspace-dock',
            title: 'Toggle workspace dock',
            help: 'Open or collapse the right-hand workspace pane.',
            keys: [mod, altMod, 'B'],
            keywords: 'dock panel right sidebar files git'
          },
          {
            id: 'toggle-terminal',
            title: 'Toggle terminal',
            help: 'Show or hide the integrated workspace terminal.',
            keys: [mod, altMod, 'T'],
            keywords: 'terminal shell console xterm dock'
          },
          {
            id: 'toggle-agents',
            title: 'Toggle agents',
            help: 'Show or hide the agents panel in an open conversation.',
            keys: [mod, altMod, 'A'],
            keywords: 'workers delegation subagents dock'
          },
          {
            id: 'switch-dock-tabs',
            title: 'Switch dock tabs',
            help: 'Jump to a visible tab by position. Use arrow keys to browse and Enter to open.',
            keys: [mod, altMod, '1–6'],
            keywords: 'dock tab files diff changes terminal preview'
          }
        ]
      },
      {
        id: 'composer',
        title: 'Composer',
        items: [
          {
            id: 'send-message',
            title: 'Send message',
            keys: sendKey === 'enter' ? ['Enter'] : [mod, 'Enter'],
            keywords: 'submit prompt return enter chat'
          },
          {
            id: 'insert-newline',
            title: 'Insert new line',
            keys: ['Shift', 'Enter'],
            keywords: 'newline break multiline composer'
          },
          {
            id: 'follow-up-reply',
            title: 'Follow-up while replying',
            help:
              followUp === 'queue'
                ? 'Queues your message for the next turn while a reply is streaming.'
                : 'Steers the current reply in place while it is still running.',
            keys: [mod, 'Enter'],
            keywords: 'queue steer follow up streaming reply guide'
          },
          {
            id: 'trigger-skills',
            title: 'Trigger skills',
            help: 'Search and include an enabled skill directly from the composer.',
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
        items: [
          {
            id: 'exit-settings-or-deny',
            title: 'Exit settings / Deny approval',
            help: 'Return from Settings to chat, dismiss overlays, or deny a pending tool approval.',
            keys: ['Esc'],
            keywords: 'escape exit settings close cancel popover modal deny approval'
          },
          {
            id: 'clear-settings-filter',
            title: 'Clear settings filter',
            help: 'Reset the active search query when focused in a filter field.',
            keys: ['Esc'],
            keywords: 'escape search reset filter settings'
          }
        ]
      }
    ]
  }, [altMod, followUp, mod, sendKey, switchMod])

  const normalizedQuery = query.trim().toLocaleLowerCase()

  const filteredGroups = React.useMemo(() => {
    if (!normalizedQuery) return groups

    return groups.flatMap((group) => {
      const groupMatches = group.title.toLocaleLowerCase().includes(normalizedQuery)
      const items = groupMatches
        ? group.items
        : group.items.filter((item) =>
            [item.title, item.help ?? '', item.keys.join(' '), item.keywords].some((field) =>
              field.toLocaleLowerCase().includes(normalizedQuery)
            )
          )

      return items.length > 0 ? [{ ...group, items }] : []
    })
  }, [groups, normalizedQuery])

  return (
    <SettingsPageShell
      description="Read-only reference of built-in shortcuts across navigation, workspace dock, and composer."
      title="Keybindings"
    >
      <div className="space-y-2">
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
                event.stopPropagation()
                setQuery('')
              }
            }}
            placeholder="Search shortcuts, actions, or keys…"
            type="search"
            value={query}
          />
          {query ? (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                aria-label="Clear search"
                onClick={() => setQuery('')}
                size="icon-xs"
              >
                <X aria-hidden="true" />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        <p className="px-0.5 text-[12px] leading-[1.45] text-text-tertiary">
          Shortcuts are fixed reference bindings. Send-key and follow-up behavior can be changed in
          Chat settings.
        </p>
      </div>

      {filteredGroups.length > 0 ? (
        filteredGroups.map((group, index) => (
          <SettingsSectionCard
            action={
              group.id === 'composer' && navigatePage ? (
                <Button
                  ink={false}
                  onClick={() => navigatePage('chat')}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  Configure in Chat
                </Button>
              ) : undefined
            }
            anchorId={index === 0 ? 'settings-keybindings-list' : undefined}
            contentClassName={settingsRowListClass}
            key={group.id}
            padded={false}
            title={group.title}
          >
            {group.items.map((item) => (
              <SettingsRow help={item.help} key={item.id} title={item.title}>
                <ShortcutKeys keys={item.keys} />
              </SettingsRow>
            ))}
          </SettingsSectionCard>
        ))
      ) : (
        <SettingsSectionCard padded={false}>
          <Empty className="rounded-none border-0 bg-transparent py-10" ink={false}>
            <EmptyHeader>
              <EmptyTitle>No matching shortcuts</EmptyTitle>
              <EmptyDescription>No shortcuts match “{query.trim()}”.</EmptyDescription>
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
