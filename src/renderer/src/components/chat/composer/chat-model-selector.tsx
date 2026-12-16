import { Button, SearchPopover, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { ProviderIcon } from '@renderer/components/providers/provider-icon'
import type { ProviderCatalog } from '@renderer/components/settings/providers/provider-library'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import type { CustomProvider, ModelEntry } from '@shared/data/schemas/provider'
import { BoxesIcon, CheckIcon, ChevronDownIcon } from 'lucide-react'
import * as React from 'react'

import { handleComposerListNavigation } from './composer-list-navigation'
import { EnsureComposerTooltipProvider } from './composer-tooltip-context'

type EligibleModel = ModelEntry & {
  providerIcon?: CustomProvider['icon']
  providerLabel: string
}

type ChatModelSelectorProps = {
  disabled?: boolean
  library: ProviderCatalog | null
  onSelect: (modelId: string) => void
  selectedModelId?: string | null
}

function getProviderDetails(
  library: ProviderCatalog,
  providerId: string
): Pick<EligibleModel, 'providerIcon' | 'providerLabel'> {
  const customProvider = library.customProviders.find(({ id }) => id === providerId)
  if (customProvider)
    return { providerIcon: customProvider.icon, providerLabel: customProvider.name }
  if (providerId === 'ollama') return { providerLabel: 'Ollama' }
  return { providerLabel: providerId }
}

function getEligibleModels(library: ProviderCatalog | null): EligibleModel[] {
  if (!library) return []

  const enabledProviderIds = new Set(library.enabledProviderIds)

  return library.models.flatMap((model) => {
    if (!model.enabled || !enabledProviderIds.has(model.providerId)) return []

    return [
      {
        ...getProviderDetails(library, model.providerId),
        displayName: model.name,
        enabled: model.enabled,
        id: model.id,
        modelId: model.modelId,
        // SAFETY: catalog models mirror persisted entries, whose provider is a ModelProvider.
        provider: model.providerId as ModelEntry['provider']
      }
    ]
  })
}

function ChatModelSelector({
  disabled = false,
  library,
  onSelect,
  selectedModelId
}: ChatModelSelectorProps): React.JSX.Element {
  const { clearHighlight, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [tooltipOpen, setTooltipOpen] = React.useState(false)
  const eligibleModels = React.useMemo(() => getEligibleModels(library), [library])
  const currentModelId = selectedModelId ?? library?.selectedModelId
  const selectedModel = React.useMemo(
    () => eligibleModels.find(({ id }) => id === currentModelId),
    [currentModelId, eligibleModels]
  )

  const handleMenuOpenChange = React.useCallback((next: boolean): void => {
    setMenuOpen(next)
    if (next) setTooltipOpen(false)
  }, [])

  const triggerButton = (
    <Button
      aria-label={selectedModel?.displayName ?? 'Select model'}
      className="chat-model-selector__trigger h-7 min-w-0 max-w-[min(42cqw,18rem)] shrink gap-1.5 rounded-lg border-0 bg-transparent px-2 text-xs font-normal text-text-secondary transition-colors duration-150 hover:bg-muted/75 hover:text-text-primary"
      disabled={disabled || !library}
      ink={false}
      type="button"
      variant="ghost"
    >
      {selectedModel ? (
        <ProviderIcon
          className="size-4 shrink-0 rounded-sm"
          customIcon={selectedModel.providerIcon}
          providerId={selectedModel.provider}
        />
      ) : (
        <BoxesIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      )}
      <span className="chat-composer-footer__label truncate">
        {selectedModel?.displayName ?? 'Select model'}
      </span>
      <ChevronDownIcon
        aria-hidden="true"
        className="chat-composer-footer__chevron size-3.5 text-muted-foreground"
      />
    </Button>
  )

  const hasTooltip = Boolean(selectedModel)
  const popover = (
    <div className="chat-model-selector min-w-0" onKeyDownCapture={handleComposerListNavigation}>
      <SearchPopover
        align="start"
        contentClassName="w-96 max-w-[calc(100vw-2rem)] overflow-visible"
        open={menuOpen}
        onOpenChange={handleMenuOpenChange}
        searchLabel="Search models"
        searchPlaceholder="Search models"
        side="top"
        trigger={
          hasTooltip ? <TooltipTrigger asChild>{triggerButton}</TooltipTrigger> : triggerButton
        }
      >
        {({ close, query }) => {
          const normalizedQuery = query.trim().toLocaleLowerCase()
          const visibleModels = normalizedQuery
            ? eligibleModels.filter(({ displayName, modelId, providerLabel }) =>
                [displayName, modelId, providerLabel].some((item) =>
                  item.toLocaleLowerCase().includes(normalizedQuery)
                )
              )
            : eligibleModels
          const modelsByProvider = Map.groupBy(visibleModels, ({ provider }) => provider)
          const modelIndexes = new Map(visibleModels.map((model, index) => [model.id, index]))

          return modelsByProvider.size ? (
            <div
              aria-label="Available models"
              className="relative max-h-[min(20rem,calc(var(--radix-popover-content-available-height)-2.5rem))] overflow-y-auto p-1.5"
              onMouseLeave={clearHighlight}
              role="listbox"
            >
              <span
                {...highlightProps}
                className={`${highlightProps.className} inset-x-1.5 rounded-md bg-accent`}
              />
              <div className="flex flex-col gap-1">
                {[...modelsByProvider].map(([providerId, models], index) => {
                  const [{ providerIcon, providerLabel }] = models

                  return (
                    <section
                      aria-label={providerLabel}
                      className={index > 0 ? 'border-t border-border-subtle pt-1.5' : undefined}
                      key={providerId}
                    >
                      <div className="flex items-center gap-2 px-2 pb-1 pt-1.5 text-xs font-medium text-muted-foreground">
                        <ProviderIcon
                          className="size-3.5 rounded-sm"
                          customIcon={providerIcon}
                          providerId={providerId}
                        />
                        <span>{providerLabel}</span>
                      </div>
                      {models.map((model) => (
                        <Button
                          {...getItemProps(modelIndexes.get(model.id) ?? 0)}
                          aria-label={model.displayName}
                          aria-selected={model.id === currentModelId}
                          className="relative z-10 h-auto min-h-8 w-full justify-between gap-3 px-2 py-1.5 text-left text-sm hover:bg-transparent focus-visible:bg-accent focus-visible:ring-inset"
                          ink={false}
                          key={model.id}
                          disabled={disabled}
                          onClick={() => {
                            if (disabled) return
                            onSelect(model.id)
                            close()
                          }}
                          role="option"
                          type="button"
                          variant="ghost"
                        >
                          <span className="min-w-0 truncate">{model.displayName}</span>
                          <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
                            <span className="truncate font-mono text-xs">{model.modelId}</span>
                            <span
                              aria-hidden="true"
                              className="flex size-4 shrink-0 items-center justify-center"
                            >
                              {model.id === currentModelId && (
                                <CheckIcon className="size-3.5 text-foreground" />
                              )}
                            </span>
                          </span>
                        </Button>
                      ))}
                    </section>
                  )
                })}
              </div>
            </div>
          ) : (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              {eligibleModels.length
                ? 'No models match your search.'
                : 'Enable a provider and model in Settings to chat.'}
            </p>
          )
        }}
      </SearchPopover>
    </div>
  )

  if (!selectedModel) return popover

  return (
    <EnsureComposerTooltipProvider>
      <Tooltip
        open={tooltipOpen && !menuOpen}
        onOpenChange={(next) => setTooltipOpen(!menuOpen && next)}
      >
        {popover}
        {menuOpen ? null : (
          <TooltipContent align="start" side="bottom">
            {selectedModel.displayName}
          </TooltipContent>
        )}
      </Tooltip>
    </EnsureComposerTooltipProvider>
  )
}

export { ChatModelSelector, getEligibleModels }
