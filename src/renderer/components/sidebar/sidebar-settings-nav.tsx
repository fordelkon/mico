import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Kbd,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { ArrowLeft, ChevronRight, Search, X } from 'lucide-react'
import * as React from 'react'
import {
  moreSettings,
  primarySettings,
  type SettingsDeepHit,
  type SettingsPage,
  searchSettings,
  settingsItems
} from '../settings/settings-catalog'

const pageLabelById = new Map<SettingsPage, string>(
  settingsItems.map((item) => [item.page, item.label])
)

type SettingsSearchResult = { page: SettingsPage; hit?: SettingsDeepHit }

type SidebarSettingsHeaderProps = {
  resultsId: string
  filter: string
  isFilteringSettings: boolean
  flatSearchResults: readonly SettingsSearchResult[]
  boundedResultIndex: number
  settingsSearchInputRef: React.RefObject<HTMLInputElement | null>
  resultItemRefs: React.RefObject<Map<number, HTMLButtonElement | null>>
  onBackFromSettings: () => void
  onFilterChange: (value: string) => void
  onActiveResultIndexChange: (index: number) => void
  onSelectSettings: (page: SettingsPage, hit?: SettingsDeepHit) => void
}

function SidebarSettingsHeader({
  resultsId,
  filter,
  isFilteringSettings,
  flatSearchResults,
  boundedResultIndex,
  settingsSearchInputRef,
  resultItemRefs,
  onBackFromSettings,
  onFilterChange,
  onActiveResultIndexChange,
  onSelectSettings
}: SidebarSettingsHeaderProps): React.JSX.Element {
  const hasResults = isFilteringSettings && flatSearchResults.length > 0
  return (
    <div className="flex flex-col gap-2 px-3.5 pt-1 pb-2">
      <SidebarMenuButton
        className="h-8.5 gap-2 rounded-lg px-2.5 text-[13px] font-medium text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-sidebar-row-hover hover:text-text-primary active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3.75 [&_svg]:text-text-tertiary hover:[&_svg]:text-text-primary"
        onClick={onBackFromSettings}
      >
        <ArrowLeft aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">Back to chat</span>
        <Kbd
          aria-hidden="true"
          className="app-sidebar__hint-kbd ml-auto shrink-0"
          ink={false}
          seed="shortcut-back-to-chat"
        >
          Esc
        </Kbd>
      </SidebarMenuButton>
      <InputGroup
        className="h-8 rounded-lg border-border-subtle bg-surface-primary/80 shadow-none dark:bg-surface-primary/70"
        ink={false}
      >
        <InputGroupAddon align="inline-start" className="pl-2.5 text-text-tertiary">
          <Search aria-hidden="true" className="size-3.5" />
        </InputGroupAddon>
        <InputGroupInput
          aria-activedescendant={hasResults ? `${resultsId}-${boundedResultIndex}` : undefined}
          aria-autocomplete="list"
          aria-controls={hasResults ? resultsId : undefined}
          aria-expanded={hasResults}
          aria-label="Search settings"
          className="h-full text-[13px] caret-brand md:text-[13px] placeholder:text-text-tertiary"
          onChange={(event) => onFilterChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.defaultPrevented) return
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              if (filter) onFilterChange('')
              else onBackFromSettings()
              return
            }
            if (!hasResults) return
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              const next = (boundedResultIndex + 1) % flatSearchResults.length
              onActiveResultIndexChange(next)
              resultItemRefs.current.get(next)?.scrollIntoView?.({ block: 'nearest' })
              return
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              const next =
                (boundedResultIndex - 1 + flatSearchResults.length) % flatSearchResults.length
              onActiveResultIndexChange(next)
              resultItemRefs.current.get(next)?.scrollIntoView?.({ block: 'nearest' })
              return
            }
            if (event.key === 'Enter') {
              const target = flatSearchResults[boundedResultIndex]
              if (!target) return
              event.preventDefault()
              onSelectSettings(target.page, target.hit)
            }
          }}
          placeholder="Search settings…"
          ref={settingsSearchInputRef}
          role="combobox"
          type="text"
          value={filter}
        />
        {hasResults || filter ? (
          <InputGroupAddon align="inline-end" className="gap-1.5 pr-1.5 has-[>button]:mr-0">
            {hasResults && (
              <span
                className="shrink-0 text-xs font-normal text-text-tertiary tabular-nums"
                role="status"
              >
                <span className="sr-only">Result </span>
                {boundedResultIndex + 1} / {flatSearchResults.length}
              </span>
            )}
            {filter ? (
              <InputGroupButton
                aria-label="Clear settings search"
                className="size-5 rounded-md text-text-tertiary hover:bg-surface-hover hover:text-text-primary active:scale-[0.94] motion-reduce:transition-none motion-reduce:active:scale-100"
                onClick={() => {
                  onFilterChange('')
                  settingsSearchInputRef.current?.focus()
                }}
                size="icon-xs"
              >
                <X aria-hidden="true" className="size-3" />
              </InputGroupButton>
            ) : null}
          </InputGroupAddon>
        ) : null}
      </InputGroup>
    </div>
  )
}

type SidebarSettingsNavProps = {
  resultsId: string
  isFilteringSettings: boolean
  searchMatches: ReturnType<typeof searchSettings>
  flatSearchResults: readonly SettingsSearchResult[]
  boundedResultIndex: number
  settingsPage: SettingsPage
  showMore: boolean
  resultItemRefs: React.RefObject<Map<number, HTMLButtonElement | null>>
  onActiveResultIndexChange: (index: number) => void
  onSelectSettings: (page: SettingsPage, hit?: SettingsDeepHit) => void
  onToggleShowMore: () => void
}

function SidebarSettingsNav({
  resultsId,
  isFilteringSettings,
  searchMatches,
  flatSearchResults,
  boundedResultIndex,
  settingsPage,
  showMore,
  resultItemRefs,
  onActiveResultIndexChange,
  onSelectSettings,
  onToggleShowMore
}: SidebarSettingsNavProps): React.JSX.Element {
  const activeExtra = moreSettings.find(({ page }) => page === settingsPage)
  const browsingItems = showMore ? settingsItems : primarySettings
  const settingsHighlight = useGlidingHighlight<HTMLLIElement>()
  const selectedPageRef = React.useRef<HTMLButtonElement>(null)
  const lastPointerRef = React.useRef<{ x: number; y: number } | null>(null)
  React.useLayoutEffect(() => {
    if (!isFilteringSettings) selectedPageRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [isFilteringSettings, settingsPage])

  const handleResultPointerMove = (
    event: React.PointerEvent<HTMLButtonElement>,
    index: number
  ): void => {
    const last = lastPointerRef.current
    if (last && last.x === event.clientX && last.y === event.clientY) return
    lastPointerRef.current = { x: event.clientX, y: event.clientY }
    if (index === boundedResultIndex) return
    onActiveResultIndexChange(index)
  }

  if (isFilteringSettings) {
    if (flatSearchResults.length === 0) {
      return (
        <div className="space-y-1 px-4 py-5 text-[13px]" role="status">
          <p className="font-medium text-text-primary">No matching settings.</p>
          <p className="text-text-secondary">
            Try a shorter term or press Esc to clear the search.
          </p>
        </div>
      )
    }

    return (
      <SidebarMenu
        aria-label="Settings search results"
        className="relative pb-4"
        id={resultsId}
        onPointerEnter={(event) => {
          lastPointerRef.current = { x: event.clientX, y: event.clientY }
        }}
        role="listbox"
      >
        {searchMatches.pages.length > 0 ? (
          <li className="px-4 pt-1 pb-1 text-xs font-medium text-text-tertiary" role="presentation">
            Pages
          </li>
        ) : null}
        {searchMatches.pages.map(({ page, label, Icon }, pageIndex) => {
          const isSelected = pageIndex === boundedResultIndex
          return (
            <SidebarMenuItem className="relative z-10 mx-1.5 my-px" key={page} role="presentation">
              <SidebarMenuButton
                aria-current={settingsPage === page ? 'page' : undefined}
                aria-selected={isSelected}
                id={`${resultsId}-${pageIndex}`}
                role="option"
                tabIndex={-1}
                className="h-8.5 gap-2.5 rounded-lg px-2.5 text-[13px] font-normal text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-sidebar-row-hover hover:text-text-primary active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 data-[selected=true]:bg-sidebar-row-active data-[selected=true]:font-medium data-[selected=true]:text-text-primary data-[selected=true]:shadow-(--sidebar-row-active-shadow) motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3.75 [&_svg]:text-text-tertiary data-[selected=true]:[&_svg]:text-text-primary"
                data-selected={isSelected || undefined}
                isActive={isSelected}
                onClick={() => {
                  onActiveResultIndexChange(pageIndex)
                  onSelectSettings(page)
                }}
                onPointerMove={(event) => handleResultPointerMove(event, pageIndex)}
                ref={(node) => {
                  resultItemRefs.current.set(pageIndex, node)
                }}
              >
                <Icon aria-hidden="true" />
                <span className="truncate">{label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )
        })}
        {searchMatches.deepHits.length > 0 ? (
          <li
            className={
              searchMatches.pages.length > 0
                ? 'mt-2 px-4 pt-1.5 pb-1 text-xs font-medium text-text-tertiary'
                : 'px-4 pt-1 pb-1 text-xs font-medium text-text-tertiary'
            }
            role="presentation"
          >
            Settings
          </li>
        ) : null}
        {searchMatches.deepHits.map((hit, hitOffset) => {
          const flatIndex = searchMatches.pages.length + hitOffset
          const isSelected = flatIndex === boundedResultIndex
          const parentLabel = pageLabelById.get(hit.page) ?? hit.page
          return (
            <SidebarMenuItem
              className="relative z-10 mx-1.5 my-px"
              key={hit.id}
              role="presentation"
            >
              <SidebarMenuButton
                aria-selected={isSelected}
                id={`${resultsId}-${flatIndex}`}
                role="option"
                tabIndex={-1}
                className="h-auto min-h-10 flex-col items-start gap-0.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-sidebar-row-hover hover:text-text-primary active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 data-[selected=true]:bg-sidebar-row-active data-[selected=true]:text-text-primary data-[selected=true]:shadow-(--sidebar-row-active-shadow) motion-reduce:transition-none motion-reduce:active:scale-100"
                data-selected={isSelected || undefined}
                isActive={isSelected}
                onClick={() => {
                  onActiveResultIndexChange(flatIndex)
                  onSelectSettings(hit.page, hit)
                }}
                onPointerMove={(event) => handleResultPointerMove(event, flatIndex)}
                ref={(node) => {
                  resultItemRefs.current.set(flatIndex, node)
                }}
              >
                <span className="w-full truncate text-[13px] leading-snug font-medium">
                  {hit.title}
                </span>
                <span className="w-full truncate text-[11px] leading-tight font-normal text-text-tertiary">
                  {parentLabel}
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )
        })}
      </SidebarMenu>
    )
  }

  return (
    <SidebarMenu
      aria-label="Settings"
      className="relative pb-4"
      {...settingsHighlight.containerProps}
    >
      <span
        {...settingsHighlight.highlightProps}
        className={`${settingsHighlight.highlightProps.className} inset-x-1.5 rounded-lg bg-sidebar-row-hover`}
      />
      {browsingItems.map(({ page, label, Icon, group }, index) => {
        const isGroupStart = browsingItems[index - 1]?.group !== group
        return (
          <React.Fragment key={page}>
            {isGroupStart ? (
              <li
                className={
                  index === 0
                    ? 'px-4 pt-1 pb-1 text-xs font-medium text-text-tertiary'
                    : 'mt-2 px-4 pt-1.5 pb-1 text-xs font-medium text-text-tertiary'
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
                ref={settingsPage === page ? selectedPageRef : undefined}
                className="h-8.5 gap-2.5 rounded-lg px-2.5 text-[13px] font-normal text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-transparent hover:text-text-primary active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 data-active:font-medium data-[active=true]:bg-sidebar-row-active data-[active=true]:text-text-primary data-[active=true]:shadow-(--sidebar-row-active-shadow) motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3.75 [&_svg]:text-text-tertiary data-[active=true]:[&_svg]:text-text-primary"
                isActive={settingsPage === page}
                onClick={() => onSelectSettings(page)}
              >
                <Icon aria-hidden="true" />
                <span className="truncate">{label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            {index === primarySettings.length - 1 ? (
              <SidebarMenuItem
                {...settingsHighlight.getItemProps('more')}
                className="relative z-10 mx-1.5 mt-2"
              >
                <SidebarMenuButton
                  aria-expanded={showMore}
                  aria-label="More settings"
                  className="h-8.5 gap-2.5 rounded-lg px-2.5 text-[13px] text-text-tertiary transition-[background-color,color,transform] duration-150 ease-out hover:bg-transparent hover:text-text-primary active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 motion-reduce:transition-none motion-reduce:active:scale-100"
                  onClick={onToggleShowMore}
                >
                  <ChevronRight
                    aria-hidden="true"
                    className={
                      showMore
                        ? 'size-3.75 rotate-90 transition-transform duration-200 ease-ll-out motion-reduce:transition-none'
                        : 'size-3.75 transition-transform duration-200 ease-ll-out motion-reduce:transition-none'
                    }
                  />
                  <span>{showMore ? 'Show less' : 'More settings'}</span>
                  {!showMore && (
                    <span className="ml-auto truncate text-xs tabular-nums">
                      {activeExtra?.label ?? moreSettings.length}
                    </span>
                  )}
                </SidebarMenuButton>
              </SidebarMenuItem>
            ) : null}
          </React.Fragment>
        )
      })}
    </SidebarMenu>
  )
}

export { type SettingsSearchResult, SidebarSettingsHeader, SidebarSettingsNav }
