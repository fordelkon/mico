import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Spinner,
  Toggle
} from '@mico/ui'
import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import { useListReorderAnimation } from '@renderer/hooks/use-list-reorder-animation'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { ModelProvider, ProviderConfiguration } from '@shared/data/schemas/provider'
import type { AddModelRequest } from '@shared/ipc/schemas/providers'
import { CpuIcon, DownloadIcon, PlusIcon, SearchIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsSectionCard } from '../settings-shell'

type ProviderStatus = { kind: 'error' | 'success'; message: string } | null

function ProviderModelsSection({
  isCustomProvider,
  onModelsFetched,
  onFetchStart,
  onStatusChange,
  providerConfiguration,
  providerId,
  providerLabel
}: {
  isCustomProvider: boolean
  onFetchStart: () => void
  onModelsFetched: () => void
  onStatusChange: (status: ProviderStatus) => void
  providerConfiguration: ProviderConfiguration
  providerId: ModelProvider
  providerLabel: string
}): React.JSX.Element {
  const { addModel, syncModels, toggleModel } = useProviderLibraryActions()
  const { library } = useProviderLibraryState()
  const [hasFetchedModels, setHasFetchedModels] = React.useState(false)
  const [isFetchingModels, setIsFetchingModels] = React.useState(false)
  const [modelsSearch, setModelsSearch] = React.useState('')
  const [modelId, setModelId] = React.useState('')
  const [displayName, setDisplayName] = React.useState('')
  const [isAddingModel, setIsAddingModel] = React.useState(false)
  const models = library.models.filter((model) => model.providerId === providerId)
  const hasModels = hasFetchedModels || models.length > 0
  const filteredModels = models.filter((model) =>
    model.name.toLowerCase().includes(modelsSearch.toLowerCase())
  )
  const sortedModels = sortByEnabledOrder(
    filteredModels,
    library.enabledModelIds,
    (model) => model.id
  )
  const modelOrderKey = sortedModels
    .map((model) => `${model.id}:${model.enabled ? '1' : '0'}`)
    .join('\0')
  const modelReorderAnimation = useListReorderAnimation(modelOrderKey)

  const fetchModels = async (): Promise<void> => {
    setIsFetchingModels(true)
    onFetchStart()

    try {
      const discoveredModels = await window.api.providers.discoverModels(providerConfiguration)
      await syncModels(providerId, discoveredModels)
      setHasFetchedModels(true)
      onModelsFetched()
    } catch (error) {
      onStatusChange({
        kind: 'error',
        message: error instanceof Error ? error.message : 'The provider returned an unknown error.'
      })
    } finally {
      setIsFetchingModels(false)
    }
  }

  const addManualModel = async (): Promise<void> => {
    const trimmedModelId = modelId.trim()
    if (!trimmedModelId) return

    setIsAddingModel(true)
    onFetchStart()
    try {
      const manualModel: AddModelRequest = {
        provider: providerId,
        modelId: trimmedModelId
      }
      if (displayName.trim()) manualModel.displayName = displayName.trim()
      await addModel(manualModel)
      setModelId('')
      setDisplayName('')
      setHasFetchedModels(true)
      onModelsFetched()
    } catch (error) {
      onStatusChange({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Unable to add the model.'
      })
    } finally {
      setIsAddingModel(false)
    }
  }

  return (
    <SettingsSectionCard
      action={
        <Button
          aria-label={`Fetch ${providerLabel} models`}
          className="rounded-lg border-border-subtle bg-surface-primary transition-[background-color,border-color,color,transform] duration-150 ease-out hover:border-border-default hover:bg-surface-secondary/70 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
          disabled={isFetchingModels || isAddingModel}
          ink={false}
          onClick={() => void fetchModels()}
          size="sm"
          type="button"
          variant="outline"
        >
          {isFetchingModels ? (
            <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
          ) : (
            <DownloadIcon aria-hidden="true" />
          )}
          {isFetchingModels ? 'Fetching' : 'Fetch'}
        </Button>
      }
      contentClassName="overflow-hidden"
      description={
        isCustomProvider
          ? 'Fetch available models or add model IDs manually.'
          : 'Fetch and enable models available from this provider.'
      }
      headingId="models-heading"
      headingLevel="h3"
      icon={<CpuIcon />}
      padded={false}
      title={
        <span className="inline-flex items-center gap-2">
          <span>Models</span>
          {models.length > 0 ? (
            <Badge
              className="border-border-subtle bg-surface-secondary/60 font-mono text-[11px] text-text-secondary tabular-nums"
              ink={false}
              size="sm"
              variant="outline"
            >
              {models.length}
            </Badge>
          ) : null}
        </span>
      }
    >
      <div className="space-y-2.5 border-b border-border-subtle/60 bg-surface-secondary/35 p-3.5 dark:bg-surface-tertiary/35">
        {isCustomProvider ? (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void addManualModel()
            }}
          >
            <Input
              aria-label={`Model ID for ${providerLabel}`}
              className="min-w-40 flex-1 border-border-subtle bg-surface-primary font-mono"
              disabled={isFetchingModels || isAddingModel}
              ink={false}
              onChange={(event) => setModelId(event.target.value)}
              placeholder="Model ID (e.g. gpt-4o)"
              value={modelId}
            />
            <Input
              aria-label={`Display name for ${providerLabel}`}
              className="min-w-40 flex-1 border-border-subtle bg-surface-primary"
              disabled={isFetchingModels || isAddingModel}
              ink={false}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="Display Name (optional)"
              value={displayName}
            />
            <Button
              aria-label={`Add ${providerLabel} model`}
              className="rounded-lg border-border-subtle bg-surface-primary transition-[background-color,border-color,color,transform] duration-150 ease-out hover:border-border-default hover:bg-surface-secondary/70 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
              disabled={isFetchingModels || isAddingModel || !modelId.trim()}
              ink={false}
              size="sm"
              type="submit"
              variant="outline"
            >
              <PlusIcon aria-hidden="true" />
              Add
            </Button>
          </form>
        ) : null}
        <InputGroup className="border-border-subtle bg-surface-primary shadow-none" ink={false}>
          <InputGroupAddon>
            <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
          </InputGroupAddon>
          <InputGroupInput
            aria-label={`Search ${providerLabel} models`}
            className="[&::-webkit-search-cancel-button]:appearance-none"
            disabled={!hasModels}
            onChange={(event) => setModelsSearch(event.target.value)}
            placeholder="Search models"
            type="search"
            value={modelsSearch}
          />
        </InputGroup>
      </div>
      <div
        aria-label={`${providerLabel} fetched models`}
        className={
          hasModels && filteredModels.length > 0
            ? 'max-h-56 divide-y divide-border-subtle/60 overflow-y-auto'
            : undefined
        }
      >
        {isFetchingModels ? (
          <div className="flex items-center justify-center gap-2 px-3 py-9">
            <Spinner
              aria-hidden="true"
              className="size-4 text-text-secondary motion-reduce:animate-none"
            />
            <span className="text-sm text-text-secondary">Loading Models</span>
          </div>
        ) : hasModels ? (
          filteredModels.length === 0 ? (
            <Empty className="rounded-none border-0 bg-transparent py-9" ink={false}>
              <EmptyHeader>
                <EmptyMedia
                  className="size-9 rounded-lg border border-border-subtle/70 bg-surface-secondary/70 text-text-tertiary"
                  ink={false}
                  variant="icon"
                >
                  <SearchIcon aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No matching models</EmptyTitle>
                <EmptyDescription>No models match your search.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            sortedModels.map((model) => (
              <div
                className="flex items-center justify-between gap-3 px-4 py-3 transition-[background-color] duration-150 ease-out hover:bg-surface-secondary/55 motion-reduce:transition-none"
                key={model.id}
                ref={modelReorderAnimation.itemRef(model.id)}
              >
                <span
                  className={
                    model.enabled
                      ? 'min-w-0 truncate font-mono text-[13px] font-medium text-text-primary'
                      : 'min-w-0 truncate font-mono text-[13px] text-text-secondary'
                  }
                >
                  {model.name}
                </span>
                <Toggle
                  aria-label={`Enable ${model.name}`}
                  checked={model.enabled}
                  ink={false}
                  onCheckedChange={(enabled) => {
                    modelReorderAnimation.capture()
                    void toggleModel(model, enabled)
                  }}
                />
              </div>
            ))
          )
        ) : (
          <Empty className="rounded-none border-0 bg-transparent py-9" ink={false}>
            <EmptyHeader>
              <EmptyMedia
                className="size-9 rounded-lg border border-border-subtle/70 bg-surface-secondary/70 text-text-tertiary"
                ink={false}
                variant="icon"
              >
                <DownloadIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No models yet</EmptyTitle>
              <EmptyDescription>Fetch models to get started.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
    </SettingsSectionCard>
  )
}

export { ProviderModelsSection }
