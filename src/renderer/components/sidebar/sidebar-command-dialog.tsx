import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  Kbd
} from '@mico/ui'
import type { Conversation } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  ArrowLeft,
  MessageSquare,
  Monitor,
  Moon,
  PanelLeft,
  Settings,
  SquarePen,
  Sun
} from 'lucide-react'
import * as React from 'react'
import { useAppearance } from '../appearance-provider'
import {
  type SettingsDeepHit,
  type SettingsPage,
  searchSettings,
  settingsItems
} from '../settings/settings-catalog'

const DEFAULT_COMMAND_CHATS_LIMIT = 6

const appearancePreferenceLabels = {
  dark: 'Dark',
  light: 'Light',
  system: 'System'
} as const

function nextAppearancePreference(preference: keyof typeof appearancePreferenceLabels) {
  if (preference === 'system') return 'light'
  if (preference === 'light') return 'dark'
  return 'system'
}

type SidebarCommandDialogProps = {
  open: boolean
  searchQuery: string
  conversations: readonly Conversation[]
  projectsById: ReadonlyMap<string, WorkspaceProject>
  settingsActive: boolean
  shortcutModifier: string
  onOpenChange: (open: boolean) => void
  onSearchQueryChange: (query: string) => void
  onSelectConversation: (conversationId: string) => void
  onNewChat: () => void
  onOpenSettings: () => void
  onBackFromSettings: () => void
  onToggleSidebar: () => void
  onSelectSettings: (page: SettingsPage, hit?: SettingsDeepHit) => void
}

function SidebarCommandDialog({
  open,
  searchQuery,
  conversations,
  projectsById,
  settingsActive,
  shortcutModifier,
  onOpenChange,
  onSearchQueryChange,
  onSelectConversation,
  onNewChat,
  onOpenSettings,
  onBackFromSettings,
  onToggleSidebar,
  onSelectSettings
}: SidebarCommandDialogProps): React.JSX.Element {
  const { preference, setPreference } = useAppearance()
  const nextPreference = nextAppearancePreference(preference)
  const ThemeIcon = preference === 'system' ? Monitor : preference === 'light' ? Sun : Moon

  const sortedChats = React.useMemo(
    () => [...conversations].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)),
    [conversations]
  )
  const query = searchQuery.trim()
  const commandConversations = query
    ? sortedChats
    : sortedChats.slice(0, DEFAULT_COMMAND_CHATS_LIMIT)
  const matches = query.length >= 2 ? searchSettings(query).deepHits : []

  return (
    <CommandDialog
      className="app-sidebar__search-command-dialog"
      description="Search chats and application actions"
      onOpenChange={onOpenChange}
      open={open}
      title="Search"
    >
      {open ? (
        <>
          <CommandInput
            onValueChange={onSearchQueryChange}
            placeholder="Search chats, actions and settings…"
            value={searchQuery}
          />
          <CommandList>
            <CommandEmpty>No results found.</CommandEmpty>
            {commandConversations.length > 0 && (
              <>
                <CommandGroup heading="Chats">
                  {commandConversations.map((conversation) => {
                    const project = conversation.projectId
                      ? projectsById.get(conversation.projectId)
                      : undefined
                    const projectLabel =
                      project?.name ?? (conversation.projectId ? 'Unavailable workspace' : 'Chats')
                    return (
                      <CommandItem
                        key={conversation.id}
                        value={conversation.id}
                        keywords={[
                          conversation.title,
                          projectLabel,
                          project?.rootPath ?? conversation.cwd ?? ''
                        ]}
                        onSelect={() => {
                          onOpenChange(false)
                          onSelectConversation(conversation.id)
                        }}
                      >
                        <MessageSquare aria-hidden="true" />
                        <span className="min-w-0 truncate">{conversation.title}</span>
                        <span
                          data-slot="command-shortcut"
                          className="app-sidebar__search-command-meta ml-auto max-w-32 shrink-0 truncate text-[11px] font-normal tracking-normal text-text-tertiary"
                        >
                          {projectLabel}
                        </span>
                      </CommandItem>
                    )
                  })}
                </CommandGroup>
                <CommandSeparator />
              </>
            )}
            <CommandGroup heading="Quick Actions">
              <CommandItem
                keywords={['new', 'chat', 'conversation', 'compose']}
                onSelect={() => {
                  onOpenChange(false)
                  onNewChat()
                }}
                value="New chat"
              >
                <SquarePen aria-hidden="true" />
                <span className="min-w-0 truncate">New chat</span>
                <CommandShortcut>
                  <Kbd className="app-sidebar__search-command-kbd" ink={false} seed="cmd-new-chat">
                    {shortcutModifier} N
                  </Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                keywords={['sidebar', 'navigation', 'collapse', 'expand', 'toggle', 'panel']}
                onSelect={() => {
                  onOpenChange(false)
                  onToggleSidebar()
                }}
                value="Toggle sidebar"
              >
                <PanelLeft aria-hidden="true" />
                <span className="min-w-0 truncate">Toggle sidebar</span>
                <CommandShortcut>
                  <Kbd
                    className="app-sidebar__search-command-kbd"
                    ink={false}
                    seed="cmd-toggle-sidebar"
                  >
                    {shortcutModifier} B
                  </Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                keywords={['appearance', 'mode', 'color', 'theme', 'system', 'light', 'dark']}
                onSelect={() => {
                  void setPreference(nextPreference)
                }}
                value="Switch theme"
              >
                <ThemeIcon aria-hidden="true" />
                <span className="min-w-0 truncate">Switch theme</span>
                <span
                  data-slot="command-shortcut"
                  className="app-sidebar__search-command-meta ml-auto shrink-0 text-[11px] font-normal tracking-normal text-text-tertiary"
                >
                  {appearancePreferenceLabels[preference]} →{' '}
                  {appearancePreferenceLabels[nextPreference]}
                </span>
              </CommandItem>
              {settingsActive ? (
                <CommandItem
                  keywords={['back', 'chat', 'close', 'exit', 'leave', 'settings']}
                  onSelect={() => {
                    onOpenChange(false)
                    onBackFromSettings()
                  }}
                  value="Back to chat"
                >
                  <ArrowLeft aria-hidden="true" />
                  <span className="min-w-0 truncate">Back to chat</span>
                  <CommandShortcut>
                    <Kbd
                      className="app-sidebar__search-command-kbd"
                      ink={false}
                      seed="cmd-back-to-chat"
                    >
                      Esc
                    </Kbd>
                  </CommandShortcut>
                </CommandItem>
              ) : (
                <CommandItem
                  keywords={['settings', 'preferences', 'config', 'options']}
                  onSelect={() => {
                    onOpenChange(false)
                    onOpenSettings()
                  }}
                  value="Open Settings"
                >
                  <Settings aria-hidden="true" />
                  <span className="min-w-0 truncate">Open Settings</span>
                  <CommandShortcut>
                    <Kbd
                      className="app-sidebar__search-command-kbd"
                      ink={false}
                      seed="cmd-open-settings"
                    >
                      {shortcutModifier} ,
                    </Kbd>
                  </CommandShortcut>
                </CommandItem>
              )}
            </CommandGroup>
            <CommandSeparator />
            {matches.length > 0 && (
              <CommandGroup heading="Settings controls">
                {matches.map((hit) => {
                  const page = settingsItems.find((item) => item.page === hit.page)
                  if (!page) return null
                  return (
                    <CommandItem
                      key={hit.id}
                      keywords={[page.label, page.group, hit.keywords]}
                      value={`${page.label} / ${hit.title}`}
                      onSelect={() => {
                        onOpenChange(false)
                        onSelectSettings(hit.page, hit)
                      }}
                    >
                      <page.Icon aria-hidden="true" />
                      <span className="min-w-0 truncate">{hit.title}</span>
                      <span
                        aria-hidden="true"
                        data-slot="command-shortcut"
                        className="app-sidebar__search-command-meta ml-auto shrink-0 text-[11px] font-normal tracking-normal text-text-tertiary"
                      >
                        {page.label}
                      </span>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            )}
            <CommandGroup heading="Settings">
              {settingsItems.map(({ page, label, keywords, Icon, group }) => {
                const itemLabel = page === 'mcp' ? 'MCP settings' : `${label} settings`
                return (
                  <CommandItem
                    key={page}
                    keywords={[group, ...keywords.split(' ')]}
                    onSelect={() => {
                      onOpenChange(false)
                      onSelectSettings(page)
                    }}
                    value={itemLabel}
                  >
                    <Icon aria-hidden="true" />
                    <span className="min-w-0 truncate">{itemLabel}</span>
                    <span
                      aria-hidden="true"
                      data-slot="command-shortcut"
                      className="app-sidebar__search-command-meta ml-auto shrink-0 text-[11px] font-normal tracking-normal text-text-tertiary"
                    >
                      {group}
                    </span>
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
        </>
      ) : null}
    </CommandDialog>
  )
}

export { SidebarCommandDialog }
