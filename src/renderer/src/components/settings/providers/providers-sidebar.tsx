import {
  Button,
  InputGroup,
  InputGroupInput,
  Separator,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@mico/ui'
import { ProviderIcon } from '@renderer/components/providers/provider-icon'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { CustomProvider } from '@shared/data/schemas/provider'
import { PlusIcon, Search } from 'lucide-react'
import * as React from 'react'

import { CustomProviderDialog } from './custom-provider-dialog'
import './providers-sidebar.css'

type ProviderId = string

type ProviderDescriptor = {
  id: ProviderId
  label: string
  customIcon?: CustomProvider['icon']
}

const providerDescriptors: ProviderDescriptor[] = [{ id: 'ollama', label: 'Ollama' }]

const builtInProviderIds = providerDescriptors.map(({ id }) => id)

function ProvidersSidebar({
  activeProviderId,
  customProviders,
  enabledProviderIds = [],
  itemRef,
  onSelect,
  onCustomProviderAdded
}: {
  activeProviderId: ProviderId
  customProviders: CustomProvider[]
  enabledProviderIds?: ProviderId[]
  itemRef?: (providerId: ProviderId) => (element: HTMLButtonElement | null) => void
  onSelect: (providerId: ProviderId) => void
  onCustomProviderAdded: (providerId: ProviderId) => void
}): React.JSX.Element {
  const [isAddProviderDialogOpen, setIsAddProviderDialogOpen] = React.useState(false)
  const isAddProviderDialogOpenRef = React.useRef(false)
  const [isExpanded, setIsExpanded] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const railRef = React.useRef<HTMLElement>(null)
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const { containerProps, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()
  const visibleProviders = sortByEnabledOrder(
    [
      ...providerDescriptors,
      ...customProviders.map<ProviderDescriptor>(({ icon, id, name }) => ({
        customIcon: icon,
        id,
        label: name
      }))
    ].filter(({ label }) => label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())),
    enabledProviderIds,
    ({ id }) => id
  )

  const collapse = (): void => {
    setIsExpanded(false)
    setQuery('')
  }
  const collapseWhenFocusLeavesRail = (event: React.FocusEvent<HTMLElement>): void => {
    if (isAddProviderDialogOpenRef.current) {
      return
    }

    if (!railRef.current?.contains(event.relatedTarget)) {
      collapse()
    }
  }
  const collapseWhenPointerLeavesRail = (): void => {
    if (!isAddProviderDialogOpenRef.current && !railRef.current?.contains(document.activeElement)) {
      collapse()
    }
  }
  const setAddProviderDialogOpen = (open: boolean): void => {
    isAddProviderDialogOpenRef.current = open
    setIsAddProviderDialogOpen(open)
  }
  React.useEffect(() => {
    if (isExpanded) searchInputRef.current?.focus()
  }, [isExpanded])

  return (
    <TooltipProvider delayDuration={350}>
      <aside
        className="flex h-full shrink-0 flex-col overflow-hidden rounded-lg bg-sidebar shadow-sm ring-1 ring-border-subtle transition-[width] duration-200 ease-out"
        onBlurCapture={collapseWhenFocusLeavesRail}
        onMouseLeave={collapseWhenPointerLeavesRail}
        ref={railRef}
        style={{ width: isExpanded ? '13rem' : '4rem' }}
      >
        <nav aria-label="Providers" className="flex min-h-0 flex-1 flex-col">
          <div className="relative flex h-12 items-center">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-6 z-10 size-4 text-muted-foreground"
            />
            {isExpanded ? (
              <InputGroup aria-label="Provider search" className="mx-4">
                <InputGroupInput
                  aria-label="Search providers"
                  className="pl-8"
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search providers"
                  ref={searchInputRef}
                  type="search"
                  value={query}
                />
              </InputGroup>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    aria-label="Search providers"
                    className="mx-auto size-10"
                    ink={false}
                    onClick={() => setIsExpanded(true)}
                    size="icon"
                    variant="ghost"
                  />
                </TooltipTrigger>
                <TooltipContent side="right">Search providers</TooltipContent>
              </Tooltip>
            )}
          </div>
          <Separator className="mx-auto mb-3 w-12" variant="pencil" />
          <div className="min-h-0 flex-1 overflow-y-auto px-3">
            {visibleProviders.length === 0 ? (
              <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                No matching providers.
              </p>
            ) : (
              <div className="relative flex flex-col gap-2" {...containerProps}>
                <span
                  {...highlightProps}
                  className={`${highlightProps.className} inset-x-0 rounded-md bg-sidebar-row-hover`}
                />
                {visibleProviders.map((provider) => {
                  const isActive = provider.id === activeProviderId
                  const isEnabled = enabledProviderIds.includes(provider.id)
                  const highlightItemProps = getItemProps(provider.id)

                  const providerButton = (
                    <Button
                      {...highlightItemProps}
                      aria-current={isActive ? 'page' : undefined}
                      aria-label={provider.label}
                      className="relative z-10 h-10 w-full justify-start px-2 hover:bg-transparent hover:text-sidebar-accent-foreground data-[active=true]:bg-sidebar-row-active data-[active=true]:text-sidebar-accent-foreground data-[active=true]:hover:bg-sidebar-row-active data-[active=true]:after:absolute data-[active=true]:after:-left-1 data-[active=true]:after:h-5 data-[active=true]:after:w-0.5 data-[active=true]:after:rounded-full data-[active=true]:after:bg-primary"
                      data-active={isActive}
                      ink={false}
                      onClick={() => onSelect(provider.id)}
                      ref={(element) => {
                        highlightItemProps.ref(element)
                        itemRef?.(provider.id)(element)
                      }}
                      variant="ghost"
                    >
                      <span className="relative shrink-0">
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
                      {isExpanded ? <span className="ml-2 truncate">{provider.label}</span> : null}
                      {isExpanded && isEnabled ? (
                        <span
                          aria-hidden="true"
                          className="ml-auto size-2 shrink-0 rounded-full bg-primary"
                        />
                      ) : null}
                    </Button>
                  )

                  return (
                    <Tooltip key={provider.id}>
                      <TooltipTrigger asChild>{providerButton}</TooltipTrigger>
                      {!isExpanded ? (
                        <TooltipContent side="right">{provider.label}</TooltipContent>
                      ) : null}
                    </Tooltip>
                  )
                })}
              </div>
            )}
          </div>
        </nav>
        <div className="relative z-10 h-16 shrink-0">
          <Separator className="absolute top-4 left-1/2 w-12 -translate-x-1/2" variant="pencil" />
          <Tooltip>
            <CustomProviderDialog
              onAdded={onCustomProviderAdded}
              onOpenChange={setAddProviderDialogOpen}
              open={isAddProviderDialogOpen}
            >
              <TooltipTrigger asChild>
                <Button
                  aria-label="Add custom provider"
                  className="absolute top-5 left-3 h-10 justify-start gap-0 overflow-hidden px-2 transition-[width] duration-200 ease-out"
                  ink={false}
                  style={{ width: isExpanded ? 'calc(100% - 1.5rem)' : '2.5rem' }}
                  title="Add custom provider"
                  variant="ghost"
                >
                  <span className="flex size-6 shrink-0 items-center justify-center">
                    <PlusIcon aria-hidden="true" />
                  </span>
                  <span
                    className={`ml-2 whitespace-nowrap transition-opacity duration-150 ${
                      isExpanded ? 'opacity-100' : 'opacity-0'
                    }`}
                  >
                    Custom Provider
                  </span>
                </Button>
              </TooltipTrigger>
            </CustomProviderDialog>
            {!isExpanded && !isAddProviderDialogOpen ? (
              <TooltipContent side="right">Add custom provider</TooltipContent>
            ) : null}
          </Tooltip>
        </div>
      </aside>
    </TooltipProvider>
  )
}

export type { ProviderId }
export { builtInProviderIds, ProvidersSidebar }
