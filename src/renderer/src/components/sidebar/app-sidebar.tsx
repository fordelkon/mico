import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
  IconSwap,
  IconTooltipButton,
  Kbd,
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
  Plug,
  PanelLeft,
  ScrollText,
  Search,
  Settings,
  SquarePen
} from 'lucide-react'
import * as React from 'react'
import { useAppearance } from '../appearance-provider'
import type { SettingsPage } from '../settings/settings-main'
import {
  ConversationNavigation,
  groupSidebarConversations,
  type ConversationGroup
} from './conversation-navigation'
import './app-sidebar.css'

const settingsItems = [
  { page: 'providers', label: 'Providers', Icon: Bot },
  { page: 'workspaces', label: 'Workspaces', Icon: FolderOpen },
  { page: 'appearance', label: 'Appearance', Icon: Palette },
  { page: 'skills', label: 'Skills', Icon: ScrollText },
  { page: 'mcp', label: 'MCP servers', Icon: Plug }
] as const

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
  const { isMobile, openMobile, state, toggleSidebar } = useSidebar()
  const { preference, setPreference } = useAppearance()
  const collapsed = state === 'collapsed'
  const sidebarExpanded = isMobile ? openMobile : !collapsed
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

  return (
    <>
      <Sidebar
        aria-label="Sidebar"
        className="app-sidebar font-sans"
        collapsible="offcanvas"
        inert={!isMobile && collapsed ? true : undefined}
        variant="floating"
      >
        <SidebarContent className="pt-[60px]">
          <SidebarGroup>
            {settingsActive ? (
              <SidebarMenu
                aria-label="Settings"
                className="relative"
                {...settingsHighlight.containerProps}
              >
                <span
                  {...settingsHighlight.highlightProps}
                  className={`${settingsHighlight.highlightProps.className} inset-x-1.5 rounded-lg bg-sidebar-row-hover`}
                />
                {settingsItems.map(({ page, label, Icon }) => (
                  <SidebarMenuItem
                    key={page}
                    {...settingsHighlight.getItemProps(page)}
                    className="relative z-10 mx-1.5 my-px"
                  >
                    <SidebarMenuButton
                      aria-current={settingsPage === page ? 'page' : undefined}
                      className="h-[34px] rounded-lg px-[10px] text-[13px] font-normal text-text-secondary transition-colors hover:bg-transparent hover:text-text-primary data-[active=true]:bg-sidebar-row-active data-[active=true]:font-medium data-[active=true]:text-text-primary"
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
          label="Toggle sidebar"
          onClick={toggleSidebar}
          tooltip={sidebarExpanded ? 'Collapse sidebar' : 'Expand sidebar'}
        />
        <IconTooltipButton
          className="titlebar-button"
          icon={<Search aria-hidden="true" />}
          label="Search threads"
          onClick={() => setSearchOpen(true)}
          tooltip={
            <>
              <span>Search threads and actions</span>
              <Kbd>{shortcutModifier} K</Kbd>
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
          label={settingsActive ? 'Back' : 'New chat'}
          onClick={settingsActive ? onBackFromSettings : onNewChat}
          tooltip={
            settingsActive ? (
              'Back'
            ) : (
              <>
                <span>New chat</span>
                <Kbd>{shortcutModifier} N</Kbd>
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
          )}
          <CommandGroup heading="Quick Actions">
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
          </CommandGroup>
        </CommandList>
        <div aria-hidden="true" className="app-sidebar__search-command-footer">
          <span className="app-sidebar__search-command-hint">
            <span className="app-sidebar__search-command-key-pair">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
            </span>
            navigate
          </span>
          <span className="app-sidebar__search-command-hint">
            <Kbd>↵</Kbd>
            select
          </span>
          <span className="app-sidebar__search-command-hint">
            <Kbd>esc</Kbd>
            close
          </span>
        </div>
      </CommandDialog>
    </>
  )
}

const AppSidebarMemo = React.memo(AppSidebar)

export { AppSidebarMemo as AppSidebar, type AppSidebarProps }
