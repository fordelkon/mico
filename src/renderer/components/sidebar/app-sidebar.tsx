import {
  IconTooltipButton,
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
import { isMacPlatform } from '@renderer/api'
import type { Conversation } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { PanelLeftClose, PanelLeftOpen, Search, Settings, SquarePen } from 'lucide-react'
import * as React from 'react'
import { createPortal } from 'react-dom'
import {
  moreSettings,
  type SettingsPage,
  searchSettings,
  settingsItems
} from '../settings/settings-catalog'
import {
  type ConversationGroup,
  ConversationNavigation,
  getVisibleConversations,
  groupSidebarConversations
} from './conversation-navigation'
import { SidebarCommandDialog } from './sidebar-command-dialog'
import {
  type SettingsSearchResult,
  SidebarSettingsHeader,
  SidebarSettingsNav
} from './sidebar-settings-nav'
import { DEFAULT_SIDEBAR_WIDTH, writePersistedSidebarWidth } from './sidebar-width'
import { useSidebarShortcuts } from './use-sidebar-shortcuts'
import './app-sidebar.css'

type AppSidebarProps = {
  awaitingApprovalIds?: ReadonlySet<string>
  compactingConversationIds?: ReadonlySet<string>
  conversations: Conversation[]
  isLoading?: boolean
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
  onSelectSettingsAnchor?: (anchor: string | null) => void
  onSelectSettingsPage?: (page: SettingsPage) => void
  settingsPage?: SettingsPage
  settingsActive: boolean
  toolbarPortalTarget?: HTMLElement | null
}

const pageLabelById = new Map<SettingsPage, string>(
  settingsItems.map((item) => [item.page, item.label])
)

function AppSidebar({
  awaitingApprovalIds,
  compactingConversationIds,
  conversations,
  isLoading = false,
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
  onSelectSettingsAnchor,
  onSelectSettingsPage,
  settingsPage = 'providers',
  settingsActive,
  toolbarPortalTarget = null
}: AppSidebarProps): React.JSX.Element {
  const { isMobile, openMobile, resize, state, toggleSidebar } = useSidebar()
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

  const shortcutModifier = isMacPlatform() ? '⌘' : 'Ctrl'
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [searchQuery, setSearchQuery] = React.useState('')
  const handleSearchOpenChange = React.useCallback((open: boolean): void => {
    setSearchOpen(open)
    if (!open) setSearchQuery('')
  }, [])
  const handleOpenSearch = React.useCallback((): void => {
    setSearchOpen(true)
  }, [])
  const [expandedListIds, setExpandedListIds] = React.useState<ReadonlySet<string>>(() => new Set())
  const handleToggleExpandedList = React.useCallback((listId: string): void => {
    setExpandedListIds((current) => {
      const next = new Set(current)
      if (next.has(listId)) next.delete(listId)
      else next.add(listId)
      return next
    })
  }, [])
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
  const [activeResultIndex, setActiveResultIndex] = React.useState(0)
  const settingsSearchInputRef = React.useRef<HTMLInputElement>(null)
  const resultItemRefs = React.useRef<Map<number, HTMLButtonElement | null>>(new Map())

  const [prevSettingsActive, setPrevSettingsActive] = React.useState(settingsActive)
  if (prevSettingsActive !== settingsActive) {
    setPrevSettingsActive(settingsActive)
    if (!settingsActive) {
      setFilter('')
      setActiveResultIndex(0)
    }
  }
  const [showMore, setShowMore] = React.useState(() =>
    moreSettings.some((item) => item.page === settingsPage)
  )
  const [prevSettingsPage, setPrevSettingsPage] = React.useState(settingsPage)
  if (prevSettingsPage !== settingsPage) {
    setPrevSettingsPage(settingsPage)
    if (moreSettings.some((item) => item.page === settingsPage)) {
      setShowMore(true)
    }
  }
  const selectSettings = React.useCallback(
    (page: SettingsPage, anchor?: string): void => {
      if (moreSettings.some((item) => item.page === page)) setShowMore(true)
      onSelectSettingsPage?.(page)
      onSelectSettingsAnchor?.(anchor ?? null)
      if (!settingsActive) onOpenSettings()
    },
    [onOpenSettings, onSelectSettingsAnchor, onSelectSettingsPage, settingsActive]
  )
  const handleResetSidebarWidth = React.useCallback((): void => {
    if (!resize) return
    resize.setWidth(DEFAULT_SIDEBAR_WIDTH)
  }, [resize])

  const trimmedFilter = filter.trim()
  const isFilteringSettings = trimmedFilter.length > 0
  const searchMatches = React.useMemo(
    () => (isFilteringSettings ? searchSettings(trimmedFilter) : { pages: [], deepHits: [] }),
    [isFilteringSettings, trimmedFilter]
  )
  const flatSearchResults = React.useMemo<SettingsSearchResult[]>(
    () => [
      ...searchMatches.pages.map((item) => ({
        kind: 'page' as const,
        id: `page:${item.page}`,
        page: item.page,
        label: item.label,
        Icon: item.Icon
      })),
      ...searchMatches.deepHits.map((hit) => ({
        kind: 'hit' as const,
        id: `hit:${hit.id}`,
        page: hit.page,
        anchor: hit.anchor,
        title: hit.title,
        pageLabel: pageLabelById.get(hit.page) ?? hit.page
      }))
    ],
    [searchMatches]
  )
  const [prevFilter, setPrevFilter] = React.useState(filter)
  if (prevFilter !== filter) {
    setPrevFilter(filter)
    setActiveResultIndex(0)
  }
  const boundedResultIndex =
    flatSearchResults.length > 0 ? Math.min(activeResultIndex, flatSearchResults.length - 1) : 0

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
      if (isGroupOpen(group)) {
        visible.push(
          ...getVisibleConversations(
            group.conversations,
            activeConversationId,
            expandedListIds.has(group.id)
          )
        )
      }
    }
    visible.push(
      ...getVisibleConversations(recent, activeConversationId, expandedListIds.has('recent'))
    )
    return visible.slice(0, 9)
  }, [activeConversationId, expandedListIds, groups, isGroupOpen, recent])

  const shortcutIndexes = React.useMemo(
    () => new Map(shortcutTargets.map(({ id }, index) => [id, index + 1])),
    [shortcutTargets]
  )

  const commandKeyPressed = useSidebarShortcuts({
    settingsActive,
    settingsSearchInputRef,
    shortcutTargets,
    onOpenSearch: handleOpenSearch,
    onNewChat,
    onOpenSettings,
    onBackFromSettings,
    onSelectConversation: handleConversationSelection
  })

  const toolbar = (
    <div
      aria-label="Sidebar actions"
      className="app-sidebar__toolbar titlebar-control-group"
      role="toolbar"
    >
      <IconTooltipButton
        aria-expanded={sidebarExpanded}
        className="app-sidebar__toggle titlebar-button"
        icon={
          sidebarExpanded ? (
            <PanelLeftClose aria-hidden="true" />
          ) : (
            <PanelLeftOpen aria-hidden="true" />
          )
        }
        ink={false}
        label="Toggle sidebar"
        onClick={toggleSidebar}
        tooltip={
          <>
            <span>{sidebarExpanded ? 'Collapse sidebar' : 'Expand sidebar'}</span>
            <Kbd ink={false} seed="shortcut-toggle-sidebar">
              {shortcutModifier} B
            </Kbd>
          </>
        }
      />
      <IconTooltipButton
        className="titlebar-button"
        icon={<Search aria-hidden="true" />}
        ink={false}
        label="Search chats"
        onClick={() => handleSearchOpenChange(true)}
        tooltip={
          <>
            <span>Search chats and actions</span>
            <Kbd ink={false} seed="shortcut-search">
              {shortcutModifier} K
            </Kbd>
          </>
        }
      />
      <IconTooltipButton
        className="titlebar-button"
        icon={<SquarePen aria-hidden="true" />}
        ink={false}
        label="New chat"
        onClick={onNewChat}
        tooltip={
          <>
            <span>New chat</span>
            <Kbd ink={false} seed="shortcut-new-chat">
              {shortcutModifier} N
            </Kbd>
          </>
        }
      />
    </div>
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
        <SidebarHeader className="shrink-0 gap-0 p-0 pt-14">
          {settingsActive ? (
            <SidebarSettingsHeader
              boundedResultIndex={boundedResultIndex}
              filter={filter}
              flatSearchResults={flatSearchResults}
              isFilteringSettings={isFilteringSettings}
              onActiveResultIndexChange={setActiveResultIndex}
              onBackFromSettings={onBackFromSettings}
              onFilterChange={setFilter}
              onSelectSettings={selectSettings}
              resultItemRefs={resultItemRefs}
              settingsSearchInputRef={settingsSearchInputRef}
            />
          ) : null}
        </SidebarHeader>
        <SidebarContent className="pt-0">
          <SidebarGroup className={settingsActive ? 'pt-0' : undefined}>
            {settingsActive ? (
              <SidebarSettingsNav
                boundedResultIndex={boundedResultIndex}
                flatSearchResults={flatSearchResults}
                isFilteringSettings={isFilteringSettings}
                onActiveResultIndexChange={setActiveResultIndex}
                onSelectSettings={selectSettings}
                onToggleShowMore={() => setShowMore((current) => !current)}
                resultItemRefs={resultItemRefs}
                searchMatches={searchMatches}
                settingsPage={settingsPage}
                showMore={showMore}
              />
            ) : (
              <ConversationNavigation
                awaitingApprovalIds={awaitingApprovalIds}
                compactingConversationIds={compactingConversationIds}
                expandedListIds={expandedListIds}
                groups={groups}
                isLoading={isLoading}
                recent={recent}
                activeConversationId={activeConversationId}
                respondingConversationIds={respondingConversationIds}
                commandKeyPressed={commandKeyPressed}
                isGroupOpen={isGroupOpen}
                onToggleExpandedList={handleToggleExpandedList}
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
          <>
            <div className="px-2.5">
              <Separator
                className="mx-1 mb-1 w-auto opacity-45"
                seed="sidebar-footer-rule"
                variant="pencil"
              />
            </div>
            <SidebarFooter>
              <SidebarMenu>
                <SidebarMenuItem className="mx-1.5">
                  <SidebarMenuButton
                    className="h-8.5 gap-2.5 rounded-lg px-2.5 text-[13px] font-normal text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-sidebar-row-hover hover:text-text-primary active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3.75 [&_svg]:text-text-tertiary hover:[&_svg]:text-text-primary"
                    onClick={onOpenSettings}
                  >
                    <Settings aria-hidden="true" />
                    <span>Settings</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarFooter>
          </>
        )}
        <SidebarResizeHandle
          className="app-sidebar__resize-handle"
          onDoubleClick={handleResetSidebarWidth}
          title="Drag to resize, double-click to reset"
        />
      </Sidebar>

      {toolbarPortalTarget ? createPortal(toolbar, toolbarPortalTarget) : toolbar}
      <SidebarCommandDialog
        conversations={conversations}
        onNewChat={onNewChat}
        onOpenChange={handleSearchOpenChange}
        onOpenSettings={onOpenSettings}
        onSearchQueryChange={setSearchQuery}
        onSelectConversation={handleConversationSelection}
        onSelectSettings={selectSettings}
        open={searchOpen}
        projectsById={projectsById}
        searchQuery={searchQuery}
        settingsActive={settingsActive}
        shortcutModifier={shortcutModifier}
      />
    </>
  )
}

const AppSidebarMemo = React.memo(AppSidebar)

export { AppSidebarMemo as AppSidebar, type AppSidebarProps }
