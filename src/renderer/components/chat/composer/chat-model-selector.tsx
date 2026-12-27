import { Button, SearchPopover, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { ProviderIcon } from '@renderer/components/providers/provider-icon'
import type { ProviderCatalog } from '@renderer/components/providers/provider-library'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import type { CustomProvider, ModelEntry, ModelProvider } from '@shared/data/schemas/provider'
import { BoxesIcon, CheckIcon, ChevronDownIcon } from 'lucide-react'
import * as React from 'react'

import { handleComposerListNavigation } from './composer-list-navigation'
import {
  EnsureComposerTooltipProvider,
  useMenuTooltipSuppression
} from './composer-tooltip-context'

type EligibleModel = ModelEntry & {
  providerIcon?: CustomProvider['icon']
  providerLabel: string
}

type ChatModelSelectorProps = {
  disabled?: boolean
  library: ProviderCatalog | null
  onConfigureProvider?: () => void
  onSelect: (modelId: string) => void
  selectedModelId?: string | null
  triggerVariant?: 'ghost' | 'outline'
}

const BUILTIN_PROVIDER_LABELS = new Map<string, string>([
  ['ollama', 'Ollama'],
  ['openai-responses', 'OpenAI Responses'],
  ['openai-compatible', 'OpenAI Compatible'],
  ['anthropic-compatible', 'Anthropic Compatible'],
  ['openai', 'OpenAI'],
  ['anthropic', 'Anthropic'],
  ['google', 'Google'],
  ['deepseek', 'DeepSeek'],
  ['openrouter', 'OpenRouter'],
  ['lmstudio', 'LM Studio']
])

function formatProviderLabel(providerId: ModelProvider): string {
  const known = BUILTIN_PROVIDER_LABELS.get(providerId.toLowerCase())
  if (known) return known
  return providerId
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ')
}

const eligibleModelsCache = new WeakMap<ProviderCatalog, EligibleModel[]>()

function getEligibleModels(library: ProviderCatalog | null): EligibleModel[] {
  if (!library) return []
  const cached = eligibleModelsCache.get(library)
  if (cached) return cached

  const enabledProviderIds = new Set(library.enabledProviderIds)
  const customProviderById = new Map(
    library.customProviders.map((provider) => [provider.id, provider])
  )

  const eligible: EligibleModel[] = []
  for (const model of library.models) {
    if (!model.enabled || !enabledProviderIds.has(model.providerId)) continue
    const customProvider = customProviderById.get(model.providerId)
    eligible.push({
      ...(customProvider
        ? { providerIcon: customProvider.icon, providerLabel: customProvider.name }
        : { providerLabel: formatProviderLabel(model.providerId) }),
      displayName: model.name,
      enabled: model.enabled,
      id: model.id,
      modelId: model.modelId,
      provider: model.providerId
    })
  }

  eligibleModelsCache.set(library, eligible)
  return eligible
}

const ChatModelSelector = React.memo(function ChatModelSelector({
  disabled = false,
  library,
  onConfigureProvider,
  onSelect,
  selectedModelId,
  triggerVariant = 'ghost'
}: ChatModelSelectorProps): React.JSX.Element {
  const { clearHighlight, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()
  const { menuOpen, onMenuOpenChange, tooltipOpen, onTooltipOpenChange } =
    useMenuTooltipSuppression()
  const eligibleModels = React.useMemo(() => getEligibleModels(library), [library])
  const currentModelId = selectedModelId ?? library?.selectedModelId
  const selectedModel = React.useMemo(
    () => eligibleModels.find(({ id }) => id === currentModelId),
    [currentModelId, eligibleModels]
  )
  const isOutline = triggerVariant === 'outline'

  if (library && !eligibleModels.length && onConfigureProvider) {
    return (
      <Button
        className="h-7 min-w-0 gap-1.5 rounded-lg px-2 text-xs font-medium text-brand-ink"
        disabled={disabled}
        ink={false}
        type="button"
        variant="ghost"
        onClick={onConfigureProvider}
      >
        <BoxesIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="truncate">Configure provider</span>
      </Button>
    )
  }

  const triggerButton = (
    <Button
      aria-label={selectedModel?.displayName ?? 'Select model'}
      className={
        isOutline
          ? 'chat-model-selector__trigger h-9 min-w-0 shrink gap-2 rounded-lg border border-input bg-surface-primary px-3 text-sm font-normal text-foreground'
          : 'chat-model-selector__trigger h-7 min-w-0 shrink gap-1.5 rounded-lg border-0 bg-transparent px-2 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary'
      }
      disabled={disabled || !library}
      ink={false}
      type="button"
      variant={triggerVariant}
    >
      {selectedModel ? (
        <ProviderIcon
          className={isOutline ? 'size-4 shrink-0 rounded-sm' : 'size-3.5 shrink-0 rounded-sm'}
          customIcon={selectedModel.providerIcon}
          providerId={selectedModel.provider}
        />
      ) : (
        <BoxesIcon
          aria-hidden="true"
          className={
            isOutline
              ? 'size-4 shrink-0 text-muted-foreground'
              : 'size-3.5 shrink-0 text-muted-foreground'
          }
        />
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
        contentClassName="w-80 max-w-[calc(100vw-2rem)] overflow-visible"
        open={menuOpen}
        onOpenChange={onMenuOpenChange}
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
                          className="relative z-10 h-auto min-h-8 w-full justify-between gap-3 px-2 py-1.5 text-left text-sm font-normal hover:bg-transparent focus-visible:ring-inset"
                          ink={false}
                          key={model.id}
                          disabled={disabled}
                          title={model.modelId !== model.displayName ? model.modelId : undefined}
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
                          <span
                            aria-hidden="true"
                            className="flex size-4 shrink-0 items-center justify-center"
                          >
                            {model.id === currentModelId && (
                              <CheckIcon className="size-3.5 text-foreground" />
                            )}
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
      <Tooltip open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
        {popover}
        {menuOpen ? null : (
          <TooltipContent align="start" side="top" sideOffset={6}>
            {selectedModel.providerLabel}
          </TooltipContent>
        )}
      </Tooltip>
    </EnsureComposerTooltipProvider>
  )
})

export { ChatModelSelector, getEligibleModels }
