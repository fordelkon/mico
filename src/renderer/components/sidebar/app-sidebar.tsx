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
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Kbd,
  Separator,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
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
  ChevronRight,
  Moon,
  PanelLeft,
  Search,
  Settings,
  SquarePen,
  X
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

import { moreSettings, primarySettings, settingsItems } from '../settings/settings-catalog'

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
  const [filter, setFilter] = React.useState('')
  const [showMore, setShowMore] = React.useState(() =>
    moreSettings.some((item) => item.page === settingsPage)
  )
  const selectSettings = (page: SettingsPage): void => {
    if (moreSettings.some((item) => item.page === page)) setShowMore(true)
    setFilter('')
    onSelectSettingsPage?.(page)
    if (!settingsActive) onOpenSettings()
  }
  const filteredItems = React.useMemo(() => {
    const terms = filter.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (terms.length === 0) return showMore ? settingsItems : primarySettings
    return settingsItems.filter((item) => {
      const haystack = `${item.group} ${item.label} ${item.keywords}`.toLowerCase()
      return terms.every((term) => haystack.includes(term))
    })
  }, [filter, showMore])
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
      if (key !== 'n' && key !== 'k' && key !== ',') return

      event.preventDefault()
      if (key === 'k') setSearchOpen(true)
      else if (key === ',') onOpenSettings()
      else onNewChat()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onNewChat, onOpenSettings])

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
        <SidebarHeader className="shrink-0 gap-0 p-0 pt-14">
          {settingsActive ? (
            <div className="px-3.5 pt-1 pb-2">
              <InputGroup
                className="h-8 rounded-lg border-border-subtle bg-surface-primary/80 shadow-none dark:bg-surface-primary/70"
                ink={false}
              >
                <InputGroupAddon align="inline-start" className="pl-2.5 text-text-tertiary">
                  <Search aria-hidden="true" className="size-3.5" />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label="Search settings"
                  className="h-full text-xs md:text-xs placeholder:text-text-tertiary/80"
                  onChange={(event) => setFilter(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setFilter('')
                    if (
                      event.key === 'Enter' &&
                      filteredItems[0] &&
                      !event.nativeEvent.isComposing
                    ) {
                      selectSettings(filteredItems[0].page)
                    }
                  }}
                  placeholder="Search settings..."
                  type="text"
                  value={filter}
                />
                {filter ? (
                  <InputGroupAddon align="inline-end" className="pr-1">
                    <InputGroupButton
                      aria-label="Clear settings search"
                      className="size-5 rounded-md text-text-tertiary hover:bg-surface-hover hover:text-text-primary active:scale-[0.94] motion-reduce:transition-none motion-reduce:active:scale-100"
                      onClick={() => setFilter('')}
                      size="icon-xs"
                    >
                      <X aria-hidden="true" className="size-3" />
                    </InputGroupButton>
                  </InputGroupAddon>
                ) : null}
              </InputGroup>
            </div>
          ) : null}
        </SidebarHeader>
        <SidebarContent className="pt-0">
          <SidebarGroup className={settingsActive ? 'pt-0' : undefined}>
            {settingsActive ? (
              <>
                {filteredItems.length === 0 ? (
                  <p className="px-3 py-6 text-center text-xs text-text-tertiary" role="status">
                    No matching settings.
                  </p>
                ) : (
                  <SidebarMenu
                    aria-label="Settings"
                    className="relative pb-4"
                    {...settingsHighlight.containerProps}
                  >
                    <span
                      {...settingsHighlight.highlightProps}
                      className={`${settingsHighlight.highlightProps.className} app-sidebar__gliding-highlight inset-x-1.5 rounded-lg bg-sidebar-row-hover`}
                    />
                    {filteredItems.map(({ page, label, Icon, group }, index) => {
                      const isGroupStart = filteredItems[index - 1]?.group !== group
                      return (
                        <React.Fragment key={page}>
                          {isGroupStart ? (
                            <li
                              className={
                                index === 0
                                  ? 'px-4 pt-1 pb-1 text-[10.5px] font-semibold tracking-eyebrow text-text-tertiary/85 uppercase'
                                  : 'mt-2 px-4 pt-1.5 pb-1 text-[10.5px] font-semibold tracking-eyebrow text-text-tertiary/85 uppercase'
                              }
                              role="presentation"
                            >
                              {group}
                            </li>
                          ) : null}
                          <SidebarMenuItem
                            {...settingsHighlight.getItemProps(page)}
                            className="relative z-10 mx-1.5 my-px"
                          >
                            <SidebarMenuButton
                              aria-current={settingsPage === page ? 'page' : undefined}
                              className="h-8.5 gap-2.5 rounded-lg px-2.5 text-[13px] font-normal text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-transparent hover:text-text-primary active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 data-[active=true]:bg-sidebar-row-active data-[active=true]:font-medium data-[active=true]:text-text-primary data-[active=true]:shadow-(--sidebar-row-active-shadow) motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3.75 [&_svg]:text-text-tertiary data-[active=true]:[&_svg]:text-text-primary"
                              isActive={settingsPage === page}
                              onClick={() => selectSettings(page)}
                              tooltip={label}
                            >
                              <Icon aria-hidden="true" />
                              <span className="truncate">{label}</span>
                            </SidebarMenuButton>
                          </SidebarMenuItem>
                          {!filter.trim() && index === primarySettings.length - 1 ? (
                            <SidebarMenuItem
                              {...settingsHighlight.getItemProps('more')}
                              className="relative z-10 mx-1.5 mt-2"
                            >
                              <SidebarMenuButton
                                aria-expanded={showMore}
                                aria-label="More settings"
                                className="h-8.5 gap-2.5 rounded-lg px-2.5 text-[13px] text-text-tertiary transition-[background-color,color,transform] duration-150 ease-out hover:bg-transparent hover:text-text-primary active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 motion-reduce:transition-none motion-reduce:active:scale-100"
                                onClick={() => setShowMore(!showMore)}
                              >
                                <ChevronRight
                                  aria-hidden="true"
                                  className={
                                    showMore
                                      ? 'size-3.75 rotate-90 transition-transform duration-200 ease-ll-out motion-reduce:transition-none'
                                      : 'size-3.75 transition-transform duration-200 ease-ll-out motion-reduce:transition-none'
                                  }
                                />
                                More
                              </SidebarMenuButton>
                            </SidebarMenuItem>
                          ) : null}
                        </React.Fragment>
                      )
                    })}
                  </SidebarMenu>
                )}
              </>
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
              <SidebarMenuItem className="mx-1.5">
                <SidebarMenuButton
                  className="h-8.5 gap-2.5 rounded-lg px-2.5 text-[13px] font-normal text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-sidebar-row-hover hover:text-text-primary active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3.75 [&_svg]:text-text-tertiary hover:[&_svg]:text-text-primary"
                  onClick={onOpenSettings}
                  tooltip={`Settings (${shortcutModifier},)`}
                >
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
              className="size-3.25"
              state={settingsActive ? 'to' : 'from'}
              to={<ArrowLeft />}
            />
          }
          ink={false}
          label={settingsActive ? 'Back' : 'New chat'}
          onClick={
            settingsActive
              ? () => {
                  setFilter('')
                  onBackFromSettings()
                }
              : onNewChat
          }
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
        {searchOpen ? (
          <>
            <CommandInput placeholder="Search threads and actions..." />
            <CommandList>
              <CommandEmpty>No results found.</CommandEmpty>
              {conversations.length > 0 && (
                <>
                  <CommandGroup heading="Conversations">
                    {conversations.map((conversation) => {
                      const project = conversation.projectId
                        ? projectsById.get(conversation.projectId)
                        : undefined
                      const projectLabel =
                        project?.name ??
                        (conversation.projectId ? 'Unavailable workspace' : 'Chats')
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
                    setSearchOpen(false)
                    onNewChat()
                  }}
                  value="New chat"
                >
                  <SquarePen aria-hidden="true" />
                  <span className="min-w-0 truncate">New chat</span>
                  <CommandShortcut>
                    <Kbd
                      className="app-sidebar__search-command-kbd"
                      ink={false}
                      seed="cmd-new-chat"
                    >
                      {shortcutModifier} N
                    </Kbd>
                  </CommandShortcut>
                </CommandItem>
                <CommandItem
                  keywords={['appearance', 'mode', 'color', 'theme', 'system', 'light', 'dark']}
                  onSelect={() => {
                    void setPreference(nextAppearancePreference(preference))
                  }}
                  value="theme system light dark"
                >
                  <Moon aria-hidden="true" />
                  <span className="min-w-0 truncate">Theme</span>
                  <CommandShortcut className="app-sidebar__search-command-badge">
                    {appearancePreferenceLabels[preference]}
                  </CommandShortcut>
                </CommandItem>
                <CommandItem
                  keywords={['settings', 'preferences', 'config', 'options']}
                  onSelect={() => {
                    setSearchOpen(false)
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
              </CommandGroup>
              <CommandSeparator />
              <CommandGroup heading="Settings">
                {settingsItems.map(({ page, label, keywords, Icon, group }) => {
                  const itemLabel = page === 'mcp' ? 'MCP settings' : `${label} settings`
                  return (
                    <CommandItem
                      key={page}
                      keywords={[group, ...keywords.split(' ')]}
                      onSelect={() => {
                        setSearchOpen(false)
                        selectSettings(page)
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
            <Separator className="bg-border-hairline" ink={false} variant="hairline" />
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
          </>
        ) : null}
      </CommandDialog>
    </>
  )
}

const AppSidebarMemo = React.memo(AppSidebar)

export { AppSidebarMemo as AppSidebar, type AppSidebarProps }
