import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  IconSwap,
  IconTooltipButton,
  Kbd,
  Separator,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarResizeHandle,
  useSidebar
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import type { Conversation } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  ArrowLeft,
  Bot,
  FolderOpen,
  Moon,
  Palette,
  PanelLeft,
  Plug,
  ScrollText,
  Search,
  Settings,
  SquarePen
} from 'lucide-react'
import * as React from 'react'
import { useAppearance } from '../appearance-provider'
import type { SettingsPage } from '../settings/settings-main'
import {
  type ConversationGroup,
  ConversationNavigation,
  groupSidebarConversations
} from './conversation-navigation'
import { writePersistedSidebarWidth } from './sidebar-width'
import './app-sidebar.css'

const settingsItems = [
  {
    page: 'providers',
    label: 'Providers',
    commandLabel: 'Providers settings',
    keywords: ['providers', 'models', 'api', 'settings'],
    Icon: Bot
  },
  {
    page: 'workspaces',
    label: 'Workspaces',
    commandLabel: 'Workspaces settings',
    keywords: ['workspaces', 'projects', 'folders', 'settings'],
    Icon: FolderOpen
  },
  {
    page: 'appearance',
    label: 'Appearance',
    commandLabel: 'Appearance settings',
    keywords: ['appearance', 'theme', 'preset', 'colors', 'settings'],
    Icon: Palette
  },
  {
    page: 'skills',
    label: 'Skills',
    commandLabel: 'Skills settings',
    keywords: ['skills', 'instructions', 'settings'],
    Icon: ScrollText
  },
  {
    page: 'mcp',
    label: 'MCP servers',
    commandLabel: 'MCP settings',
    keywords: ['mcp', 'servers', 'tools', 'settings'],
    Icon: Plug
  }
] as const

const commandSettingsOrder: readonly SettingsPage[] = [
  'appearance',
  'providers',
  'workspaces',
  'skills',
  'mcp'
]

const commandSettingsItems = commandSettingsOrder.flatMap((page) => {
  const match = settingsItems.find((item) => item.page === page)
  return match ? [match] : []
})

type AppSidebarProps = {
  awaitingApprovalIds?: ReadonlySet<string>
  compactingConversationIds?: ReadonlySet<string>
  conversations: Conversation[]
  projects?: WorkspaceProject[]
  activeConversationId: string | null
  respondingConversationIds: ReadonlySet<string>
  onDeleteConversation: (conversationId: string) => Promise<void>
  onBackFromSettings: () => void
  onNewChat: () => void
  onOpenSettings: () => void
  onRenameConversation: (conversationId: string, title: string) => Promise<void>
  onSelectConversation: (conversationId: string, options?: { focusComposer?: boolean }) => void
  onSelectProject: (project: WorkspaceProject) => void
  onSelectSettingsPage?: (page: SettingsPage) => void
  settingsPage?: SettingsPage
  settingsActive: boolean
}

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

function AppSidebar({
  awaitingApprovalIds,
  compactingConversationIds,
  conversations,
  projects = [],
  activeConversationId,
  respondingConversationIds,
  onDeleteConversation,
  onBackFromSettings,
  onNewChat,
  onOpenSettings,
  onRenameConversation,
  onSelectConversation,
  onSelectProject,
  onSelectSettingsPage,
  settingsPage = 'providers',
  settingsActive
}: AppSidebarProps): React.JSX.Element {
  const { isMobile, openMobile, resize, state, toggleSidebar } = useSidebar()
  const { preference, setPreference } = useAppearance()
  const collapsed = state === 'collapsed'
  const sidebarExpanded = isMobile ? openMobile : !collapsed
  const lastSavedWidthRef = React.useRef<number | null>(resize ? resize.width : null)

  React.useEffect(() => {
    if (!resize || resize.isResizing) return
    if (lastSavedWidthRef.current === null) {
      lastSavedWidthRef.current = resize.width
      return
    }
    if (lastSavedWidthRef.current === resize.width) return
    lastSavedWidthRef.current = resize.width
    writePersistedSidebarWidth(resize.width)
  }, [resize])
  const shortcutModifier = window.api.windowControls.platform === 'darwin' ? '⌘' : 'Ctrl'
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [commandKeyPressed, setCommandKeyPressed] = React.useState(false)
  const [selectionRequest, setSelectionRequest] = React.useState<{
    id: string
    key: number
  } | null>(null)
  const handleConversationSelection = React.useCallback(
    (id: string, options?: { focusComposer?: boolean }): void => {
      setSelectionRequest((previous) => ({ id, key: (previous?.key ?? 0) + 1 }))
      if (options) onSelectConversation(id, options)
      else onSelectConversation(id)
    },
    [onSelectConversation]
  )
  const settingsHighlight = useGlidingHighlight<HTMLLIElement>()
  const { groups, recent } = React.useMemo(
    () => groupSidebarConversations(conversations, projects),
    [conversations, projects]
  )
  const projectsById = React.useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects]
  )
  const [disclosure, setDisclosure] = React.useState<{
    openByGroupId: ReadonlyMap<string, boolean>
    activeConversationId: string | null
    defaultGroupIds: ReadonlySet<string>
    selectionKey: number | undefined
  }>(() => ({
    openByGroupId: new Map(),
    activeConversationId,
    defaultGroupIds: new Set(groups.filter(({ isDefault }) => isDefault).map(({ id }) => id)),
    selectionKey: selectionRequest?.key
  }))

  const hasDefaultGroupChange =
    groups.some((group) => group.isDefault && !disclosure.defaultGroupIds.has(group.id)) ||
    [...disclosure.defaultGroupIds].some((id) => !groups.some((g) => g.id === id && g.isDefault))

  // Reveal only the collapsed project affected by external selection or a new default,
  // preserving manual disclosure choices across Settings <-> Chat navigation.
  if (
    disclosure.activeConversationId !== activeConversationId ||
    disclosure.selectionKey !== selectionRequest?.key ||
    hasDefaultGroupChange
  ) {
    const activeChanged = disclosure.activeConversationId !== activeConversationId
    const selectionChanged = disclosure.selectionKey !== selectionRequest?.key
    const nextOpen = new Map(disclosure.openByGroupId)

    for (const group of groups) {
      const containsActive = group.conversations.some(({ id }) => id === activeConversationId)
      const requestedHere =
        selectionChanged && group.conversations.some(({ id }) => id === selectionRequest?.id)
      const becameDefault = group.isDefault && !disclosure.defaultGroupIds.has(group.id)
      if ((activeChanged && containsActive) || requestedHere || becameDefault) {
        nextOpen.set(group.id, true)
      }
    }

    setDisclosure({
      openByGroupId: nextOpen,
      activeConversationId,
      defaultGroupIds: new Set(groups.filter(({ isDefault }) => isDefault).map(({ id }) => id)),
      selectionKey: selectionRequest?.key
    })
  }

  const isGroupOpen = React.useCallback(
    (group: ConversationGroup): boolean => {
      const stored = disclosure.openByGroupId.get(group.id)
      if (stored !== undefined) return stored
      return group.isDefault || group.conversations.some(({ id }) => id === activeConversationId)
    },
    [activeConversationId, disclosure.openByGroupId]
  )

  const handleToggleGroup = React.useCallback(
    (group: ConversationGroup): void => {
      setDisclosure((current) => {
        const stored = current.openByGroupId.get(group.id)
        const currentOpen =
          stored ??
          (group.isDefault || group.conversations.some(({ id }) => id === activeConversationId))
        const nextOpen = new Map(current.openByGroupId)
        nextOpen.set(group.id, !currentOpen)
        return { ...current, openByGroupId: nextOpen }
      })
    },
    [activeConversationId]
  )

  const shortcutTargets = React.useMemo(() => {
    const visible: Conversation[] = []
    for (const group of groups) {
      if (isGroupOpen(group)) visible.push(...group.conversations)
    }
    visible.push(...recent)
    return visible.slice(0, 9)
  }, [groups, isGroupOpen, recent])

  const shortcutIndexes = React.useMemo(
    () => new Map(shortcutTargets.map(({ id }, index) => [id, index + 1])),
    [shortcutTargets]
  )

  // Keep application shortcuts available while focus is inside navigation or the composer.
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const isMacOS = window.api.windowControls.platform === 'darwin'
      const modifierPressed = isMacOS ? event.metaKey : event.ctrlKey
      if (
        !modifierPressed ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.defaultPrevented
      )
        return

      const key = event.key.toLowerCase()
      if (key !== 'n' && key !== 'k') return

      event.preventDefault()
      if (key === 'k') setSearchOpen(true)
      else onNewChat()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onNewChat])

  // Windows and Linux shells reserve Win/Super+digit for the taskbar/dock, so they use Alt.
  React.useEffect(() => {
    const isMacOS = window.api.windowControls.platform === 'darwin'
    const modifierHeld = (event: KeyboardEvent): boolean => (isMacOS ? event.metaKey : event.altKey)
    const otherModifierHeld = (event: KeyboardEvent): boolean =>
      isMacOS
        ? event.ctrlKey || event.altKey || event.shiftKey
        : event.ctrlKey || event.shiftKey || event.metaKey

    const handleKeyDown = (event: KeyboardEvent): void => {
      const active = modifierHeld(event) && !otherModifierHeld(event)
      setCommandKeyPressed(active)

      if (!active || event.isComposing || event.defaultPrevented || !/^[1-9]$/.test(event.key))
        return

      const conversation = shortcutTargets[Number(event.key) - 1]
      if (!conversation) return

      event.preventDefault()
      handleConversationSelection(conversation.id)
    }
    const handleKeyUp = (event: KeyboardEvent): void => {
      const modifierReleased = isMacOS
        ? event.key === 'Meta' || !event.metaKey
        : event.key === 'Alt' || !event.altKey
      if (modifierReleased) setCommandKeyPressed(false)
    }
    const handleWindowBlur = (): void => setCommandKeyPressed(false)

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [handleConversationSelection, shortcutTargets])

  const handleSelectSettingsFromCommand = React.useCallback(
    (page: SettingsPage): void => {
      setSearchOpen(false)
      onSelectSettingsPage?.(page)
      if (!settingsActive) onOpenSettings()
    },
    [onOpenSettings, onSelectSettingsPage, settingsActive]
  )

  return (
    <>
      <Sidebar
        aria-label="Sidebar"
        className="app-sidebar font-sans"
        collapsible="offcanvas"
        inert={!isMobile && collapsed ? true : undefined}
        variant="floating"
      >
        <SidebarContent className="pt-[56px]">
          <SidebarGroup>
            {settingsActive ? (
              <SidebarMenu
                aria-label="Settings"
                className="relative"
                {...settingsHighlight.containerProps}
              >
                <span
                  {...settingsHighlight.highlightProps}
                  className={`${settingsHighlight.highlightProps.className} app-sidebar__gliding-highlight inset-x-1.5 rounded-lg bg-sidebar-row-hover`}
                />
                {settingsItems.map(({ page, label, Icon }) => (
                  <SidebarMenuItem
                    key={page}
                    {...settingsHighlight.getItemProps(page)}
                    className="relative z-10 mx-1.5 my-px"
                  >
                    <SidebarMenuButton
                      aria-current={settingsPage === page ? 'page' : undefined}
                      className="h-[34px] rounded-lg px-[10px] text-[13px] font-normal text-text-secondary transition-colors hover:bg-transparent hover:text-text-primary data-[active=true]:bg-sidebar-row-active data-[active=true]:font-medium data-[active=true]:text-text-primary data-[active=true]:shadow-(--sidebar-row-active-shadow)"
                      isActive={settingsPage === page}
                      onClick={() => onSelectSettingsPage?.(page)}
                      tooltip={label}
                    >
                      <Icon aria-hidden="true" />
                      <span>{label}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            ) : (
              <ConversationNavigation
                awaitingApprovalIds={awaitingApprovalIds}
                compactingConversationIds={compactingConversationIds}
                groups={groups}
                recent={recent}
                activeConversationId={activeConversationId}
                respondingConversationIds={respondingConversationIds}
                commandKeyPressed={commandKeyPressed}
                isGroupOpen={isGroupOpen}
                onToggleGroup={handleToggleGroup}
                shortcutIndexes={shortcutIndexes}
                onDeleteConversation={onDeleteConversation}
                onRenameConversation={onRenameConversation}
                onSelectConversation={handleConversationSelection}
                onSelectProject={onSelectProject}
              />
            )}
          </SidebarGroup>
        </SidebarContent>
        {!settingsActive && (
          <div className="px-2.5">
            <Separator
              className="mx-1 mb-1 w-auto opacity-45"
              seed="sidebar-footer-rule"
              variant="pencil"
            />
          </div>
        )}
        <SidebarFooter>
          {!settingsActive && (
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton onClick={onOpenSettings} tooltip="Settings">
                  <Settings aria-hidden="true" />
                  <span>Settings</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          )}
        </SidebarFooter>
        <SidebarResizeHandle className="app-sidebar__resize-handle" />
      </Sidebar>

      <header className="app-sidebar__toolbar titlebar-control-group">
        <IconTooltipButton
          aria-expanded={sidebarExpanded}
          className="app-sidebar__toggle titlebar-button"
          icon={<PanelLeft aria-hidden="true" className="app-sidebar__toggle-icon" />}
          ink={false}
          label="Toggle sidebar"
          onClick={toggleSidebar}
          tooltip={sidebarExpanded ? 'Collapse sidebar' : 'Expand sidebar'}
        />
        <IconTooltipButton
          className="titlebar-button"
          icon={<Search aria-hidden="true" />}
          ink={false}
          label="Search threads"
          onClick={() => setSearchOpen(true)}
          tooltip={
            <>
              <span>Search threads and actions</span>
              <Kbd ink={false} seed="shortcut-search">
                {shortcutModifier} K
              </Kbd>
            </>
          }
        />
        <IconTooltipButton
          className="titlebar-button"
          icon={
            <IconSwap
              from={<SquarePen />}
              className="size-[13px]"
              state={settingsActive ? 'to' : 'from'}
              to={<ArrowLeft />}
            />
          }
          ink={false}
          label={settingsActive ? 'Back' : 'New chat'}
          onClick={settingsActive ? onBackFromSettings : onNewChat}
          tooltip={
            settingsActive ? (
              'Back'
            ) : (
              <>
                <span>New chat</span>
                <Kbd ink={false} seed="shortcut-new-chat">
                  {shortcutModifier} N
                </Kbd>
              </>
            )
          }
        />
      </header>
      <CommandDialog
        className="app-sidebar__search-command-dialog"
        description="Search threads and application actions"
        onOpenChange={setSearchOpen}
        open={searchOpen}
        title="Search"
      >
        <CommandInput placeholder="Search threads and actions..." />
        <CommandList>
          <CommandEmpty>No results found.</CommandEmpty>
          {searchOpen && conversations.length > 0 && (
            <>
              <CommandGroup heading="Conversations">
                {conversations.map((conversation) => {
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
                        setSearchOpen(false)
                        handleConversationSelection(conversation.id)
                      }}
                    >
                      <span className="min-w-0 truncate">{conversation.title}</span>
                      <span className="ml-auto max-w-32 truncate text-xs text-muted-foreground">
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
                setSearchOpen(false)
                onNewChat()
              }}
              value="New chat"
            >
              <SquarePen aria-hidden="true" />
              New chat
              <CommandShortcut>
                <Kbd
                  className="h-5 px-1.5 text-[10px] tracking-normal"
                  ink={false}
                  seed="cmd-new-chat"
                >
                  {shortcutModifier} N
                </Kbd>
              </CommandShortcut>
            </CommandItem>
            <CommandItem
              onSelect={() => {
                void setPreference(nextAppearancePreference(preference))
              }}
              value="theme system light dark"
            >
              <Moon aria-hidden="true" />
              Theme
              <CommandShortcut>{appearancePreferenceLabels[preference]}</CommandShortcut>
            </CommandItem>
            {commandSettingsItems.map(({ page, commandLabel, keywords, Icon }) => (
              <CommandItem
                key={page}
                keywords={[...keywords]}
                onSelect={() => handleSelectSettingsFromCommand(page)}
                value={commandLabel}
              >
                <Icon aria-hidden="true" />
                {commandLabel}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
        <Separator className="bg-border-subtle/70" ink={false} variant="hairline" />
        <div aria-hidden="true" className="app-sidebar__search-command-footer">
          <span className="app-sidebar__search-command-hint">
            <span className="app-sidebar__search-command-key-pair">
              <Kbd ink={false} seed="cmd-up">
                ↑
              </Kbd>
              <Kbd ink={false} seed="cmd-down">
                ↓
              </Kbd>
            </span>
            navigate
          </span>
          <span className="app-sidebar__search-command-hint">
            <Kbd ink={false} seed="cmd-enter">
              ↵
            </Kbd>
            select
          </span>
          <span className="app-sidebar__search-command-hint">
            <Kbd ink={false} seed="cmd-esc">
              esc
            </Kbd>
            close
          </span>
        </div>
      </CommandDialog>
    </>
  )
}

const AppSidebarMemo = React.memo(AppSidebar)

export { AppSidebarMemo as AppSidebar, type AppSidebarProps }
