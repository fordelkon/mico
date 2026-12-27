import {
  Button,
  EnsureTooltipProvider,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { ProviderIcon } from '@renderer/components/providers/provider-icon'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { CustomProvider, ModelProvider } from '@shared/data/schemas/provider'
import { PlusIcon, Search, XIcon } from 'lucide-react'
import * as React from 'react'

import { CustomProviderDialog } from './custom-provider-dialog'
import './providers-sidebar.css'

type ProviderDescriptor = {
  id: ModelProvider
  label: string
  customIcon?: CustomProvider['icon']
}

const providerDescriptors: ProviderDescriptor[] = [{ id: 'ollama', label: 'Ollama' }]

const builtInProviderIds = providerDescriptors.map(({ id }) => id)

const COMPACT_RAIL_BREAKPOINT_REM = 46

function isCompactContainerWidth(width: number): boolean {
  if (width <= 0) return false
  const rootFontSize = Number.parseFloat(
    window.getComputedStyle(document.documentElement).fontSize || '16'
  )
  const threshold =
    COMPACT_RAIL_BREAKPOINT_REM *
    (Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16)
  return width < threshold
}

const ProvidersSidebar = React.memo(function ProvidersSidebar({
  activeProviderId,
  customProviders,
  enabledProviderIds = [],
  itemRef,
  onSelect,
  onCustomProviderAdded
}: {
  activeProviderId: ModelProvider
  customProviders: CustomProvider[]
  enabledProviderIds?: ModelProvider[]
  itemRef?: (providerId: ModelProvider) => (element: HTMLButtonElement | null) => void
  onSelect: (providerId: ModelProvider) => void
  onCustomProviderAdded: (providerId: ModelProvider) => void
}): React.JSX.Element {
  const [isAddProviderDialogOpen, setIsAddProviderDialogOpen] = React.useState(false)
  const isAddProviderDialogOpenRef = React.useRef(false)
  const [isExpanded, setIsExpanded] = React.useState(false)
  const [isCompactRail, setIsCompactRail] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const railRef = React.useRef<HTMLElement>(null)
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const searchTriggerRef = React.useRef<HTMLButtonElement>(null)
  const shouldRestoreSearchFocusRef = React.useRef(false)
  const { containerProps, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()
  const allDescriptors = React.useMemo<ProviderDescriptor[]>(
    () => [
      ...providerDescriptors,
      ...customProviders.map<ProviderDescriptor>(({ icon, id, name }) => ({
        customIcon: icon,
        id,
        label: name
      }))
    ],
    [customProviders]
  )

  // Snapshot enabled order on mount so toggling providers never jumps rows under the cursor.
  const [initialEnabledProviderIds] = React.useState(() => enabledProviderIds)

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const visibleProviders = React.useMemo(
    () =>
      sortByEnabledOrder(
        allDescriptors.filter(
          ({ label }) => !normalizedQuery || label.toLocaleLowerCase().includes(normalizedQuery)
        ),
        initialEnabledProviderIds,
        ({ id }) => id
      ),
    [allDescriptors, initialEnabledProviderIds, normalizedQuery]
  )

  React.useLayoutEffect(() => {
    const container = railRef.current?.parentElement
    if (!container) return
    const sync = (): void => {
      setIsCompactRail(isCompactContainerWidth(container.clientWidth))
    }
    sync()
    const Observer = globalThis.ResizeObserver
    if (!Observer) return
    const observer = new Observer(sync)
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  const collapseIfEmpty = (): void => {
    if (query.trim().length > 0) return
    setIsExpanded(false)
  }
  const collapseWhenFocusLeavesRail = (event: React.FocusEvent<HTMLElement>): void => {
    if (isAddProviderDialogOpenRef.current) {
      return
    }

    if (!railRef.current?.contains(event.relatedTarget)) {
      collapseIfEmpty()
    }
  }
  const collapseWhenPointerLeavesRail = (): void => {
    if (!isAddProviderDialogOpenRef.current && !railRef.current?.contains(document.activeElement)) {
      collapseIfEmpty()
    }
  }
  const setAddProviderDialogOpen = (open: boolean): void => {
    isAddProviderDialogOpenRef.current = open
    setIsAddProviderDialogOpen(open)
  }
  React.useEffect(() => {
    if (isExpanded) {
      searchInputRef.current?.focus()
    } else if (shouldRestoreSearchFocusRef.current) {
      shouldRestoreSearchFocusRef.current = false
      searchTriggerRef.current?.focus()
    }
  }, [isExpanded])

  const showRailTooltips = isCompactRail && !isExpanded

  return (
    <EnsureTooltipProvider>
      <aside
        className="providers-sidebar flex h-full shrink-0 flex-col overflow-hidden border-r border-border-hairline bg-surface-well transition-[width] duration-200 ease-ll-out motion-reduce:transition-none"
        data-searching={isExpanded}
        onBlurCapture={collapseWhenFocusLeavesRail}
        onMouseLeave={collapseWhenPointerLeavesRail}
        ref={railRef}
      >
        <nav aria-label="Providers" className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-13 shrink-0 items-center border-b border-border-hairline px-2.5">
            {isExpanded ? (
              <InputGroup
                aria-label="Provider search"
                className="h-8 border-border-subtle bg-surface-primary shadow-none"
                ink={false}
              >
                <InputGroupAddon>
                  <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label="Search providers"
                  className="text-xs [&::-webkit-search-cancel-button]:appearance-none"
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      if (query) {
                        setQuery('')
                      } else {
                        shouldRestoreSearchFocusRef.current = true
                        setIsExpanded(false)
                      }
                    }
                  }}
                  placeholder="Search providers"
                  ref={searchInputRef}
                  type="search"
                  value={query}
                />
                {query ? (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      aria-label="Clear search"
                      onClick={() => {
                        setQuery('')
                        searchInputRef.current?.focus()
                      }}
                      size="icon-xs"
                    >
                      <XIcon aria-hidden="true" className="size-3" />
                    </InputGroupButton>
                  </InputGroupAddon>
                ) : null}
              </InputGroup>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    aria-label="Search providers"
                    className="providers-sidebar__search h-8 w-full justify-start gap-2.5 overflow-hidden rounded-lg px-2.5 text-text-secondary transition-[background-color,color,transform] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                    ink={false}
                    onClick={() => setIsExpanded(true)}
                    ref={searchTriggerRef}
                    variant="ghost"
                  >
                    <span className="flex size-6 shrink-0 items-center justify-center">
                      <Search aria-hidden="true" className="size-4" />
                    </span>
                    <span className="providers-sidebar__label truncate text-[13px]">
                      Search providers
                    </span>
                  </Button>
                </TooltipTrigger>
                {showRailTooltips ? (
                  <TooltipContent side="right">Search providers</TooltipContent>
                ) : null}
              </Tooltip>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-3">
            {visibleProviders.length === 0 ? (
              <p className="px-2 py-6 text-center text-xs text-text-tertiary">
                No matching providers.
              </p>
            ) : (
              <div className="relative flex flex-col gap-1.5" {...containerProps}>
                <span
                  {...highlightProps}
                  className={`${highlightProps.className} inset-x-0 rounded-lg bg-surface-hover`}
                />
                {visibleProviders.map((provider) => {
                  const isActive = provider.id === activeProviderId
                  const isEnabled = enabledProviderIds.includes(provider.id)
                  const highlightItemProps = getItemProps(provider.id)

                  const providerButton = (
                    <Button
                      {...highlightItemProps}
                      aria-current={isActive ? 'page' : undefined}
                      aria-description={isEnabled ? 'Enabled' : undefined}
                      aria-label={provider.label}
                      className="providers-sidebar__item relative z-10 h-10 w-full justify-start gap-2.5 rounded-lg px-2.5 font-medium text-text-secondary transition-[background-color,color,box-shadow,transform] duration-150 ease-ll-out hover:bg-transparent hover:text-text-primary active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 data-[active=true]:bg-surface-primary data-[active=true]:text-text-primary data-[active=true]:shadow-(--sidebar-row-active-shadow) data-[active=true]:hover:bg-surface-primary"
                      data-active={isActive}
                      ink={false}
                      onClick={() => onSelect(provider.id)}
                      ref={(element) => {
                        highlightItemProps.ref(element)
                        itemRef?.(provider.id)(element)
                      }}
                      variant="ghost"
                    >
                      <span className="relative flex size-6 shrink-0 items-center justify-center">
                        <ProviderIcon customIcon={provider.customIcon} providerId={provider.id} />
                        {!isExpanded ? (
                          <span
                            aria-hidden="true"
                            className="providers-sidebar__badge"
                            data-open={isEnabled}
                          >
                            <span className="providers-sidebar__badge-dot" />
                          </span>
                        ) : null}
                      </span>
                      <span className="providers-sidebar__label truncate text-[13px]">
                        {provider.label}
                      </span>
                      {isEnabled ? (
                        <span
                          aria-hidden="true"
                          className="providers-sidebar__label ml-auto size-1.5 shrink-0 rounded-full bg-success forced-colors:border forced-colors:border-[ButtonText] forced-colors:bg-[Highlight]"
                        />
                      ) : null}
                    </Button>
                  )

                  return (
                    <Tooltip key={provider.id}>
                      <TooltipTrigger asChild>{providerButton}</TooltipTrigger>
                      {showRailTooltips ? (
                        <TooltipContent side="right">{provider.label}</TooltipContent>
                      ) : null}
                    </Tooltip>
                  )
                })}
              </div>
            )}
          </div>
        </nav>
        <div className="shrink-0 border-t border-border-hairline px-2.5 py-2.5">
          <Tooltip>
            <CustomProviderDialog
              onAdded={onCustomProviderAdded}
              onOpenChange={setAddProviderDialogOpen}
              open={isAddProviderDialogOpen}
            >
              <TooltipTrigger asChild>
                <Button
                  aria-label="Add provider"
                  className="h-10 w-full justify-start gap-2.5 overflow-hidden rounded-lg px-2.5 text-text-secondary transition-[background-color,color,transform] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                  ink={false}
                  variant="ghost"
                >
                  <span className="flex size-6 shrink-0 items-center justify-center">
                    <PlusIcon aria-hidden="true" className="size-4" />
                  </span>
                  <span className="providers-sidebar__label truncate text-[13px] whitespace-nowrap">
                    Add provider
                  </span>
                </Button>
              </TooltipTrigger>
            </CustomProviderDialog>
            {showRailTooltips && !isAddProviderDialogOpen ? (
              <TooltipContent side="right">Add provider</TooltipContent>
            ) : null}
          </Tooltip>
        </div>
      </aside>
    </EnsureTooltipProvider>
  )
})

export { builtInProviderIds, ProvidersSidebar }
