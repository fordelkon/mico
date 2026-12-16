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
import { useListReorderAnimation } from '@renderer/hooks/use-list-reorder-animation'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { ProviderConfiguration } from '@shared/data/schemas/provider'
import type { AddModelRequest } from '@shared/ipc/schemas/providers'
import { DownloadIcon, PlusIcon, SearchIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsSectionCard } from '../settings-shell'
import { useProviderLibraryActions, useProviderLibraryState } from './provider-library'
import type { ProviderId } from './providers-sidebar'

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
  providerId: ProviderId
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
          disabled={isFetchingModels || isAddingModel}
          onClick={() => void fetchModels()}
          size="sm"
          type="button"
          variant="outline"
        >
          <DownloadIcon aria-hidden="true" />
          {isFetchingModels ? 'Fetching' : 'Fetch'}
        </Button>
      }
      contentClassName="space-y-3"
      headingId="models-heading"
      headingLevel="h3"
      shadow="hair"
      stock="card"
      title={
        <span className="inline-flex items-center gap-2">
          <span>Models</span>
          {models.length > 0 ? (
            <Badge ink={false} size="sm" variant="outline">
              {models.length}
            </Badge>
          ) : null}
        </span>
      }
    >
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
            className="min-w-44 flex-1 font-mono"
            disabled={isFetchingModels || isAddingModel}
            onChange={(event) => setModelId(event.target.value)}
            placeholder="Model ID (e.g. gpt-4o)"
            value={modelId}
          />
          <Input
            aria-label={`Display name for ${providerLabel}`}
            className="min-w-44 flex-1"
            disabled={isFetchingModels || isAddingModel}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder="Display Name (optional)"
            value={displayName}
          />
          <Button
            aria-label={`Add ${providerLabel} model`}
            disabled={isFetchingModels || isAddingModel || !modelId.trim()}
            size="sm"
            type="submit"
            variant="outline"
          >
            <PlusIcon aria-hidden="true" />
            Add
          </Button>
        </form>
      ) : null}
      <InputGroup className="rounded-lg border-input/30 bg-input/30 shadow-none">
        <InputGroupInput
          aria-label={`Search ${providerLabel} models`}
          className="[&::-webkit-search-cancel-button]:appearance-none"
          disabled={!hasModels}
          onChange={(event) => setModelsSearch(event.target.value)}
          placeholder="Search models"
          type="search"
          value={modelsSearch}
        />
        <InputGroupAddon>
          <SearchIcon aria-hidden="true" className="size-4 shrink-0 opacity-50" />
        </InputGroupAddon>
      </InputGroup>
      <div
        aria-label={`${providerLabel} fetched models`}
        className={
          hasModels && filteredModels.length > 0
            ? 'max-h-52 overflow-y-auto rounded-md border border-border-subtle bg-surface-primary'
            : undefined
        }
      >
        {isFetchingModels ? (
          <div className="flex items-center justify-center gap-2 rounded-md border border-border-subtle bg-surface-primary px-3 py-8">
            <Spinner
              aria-hidden="true"
              className="size-4 text-text-secondary motion-reduce:animate-none"
            />
            <span className="text-sm text-text-secondary">Loading Models</span>
          </div>
        ) : hasModels ? (
          filteredModels.length === 0 ? (
            <Empty className="border bg-surface-primary/60 py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SearchIcon aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No matching models</EmptyTitle>
                <EmptyDescription>No models match your search.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            sortedModels.map((model) => (
              <div
                className="flex items-center justify-between gap-3 border-b border-border-subtle px-3 py-2.5 last:border-b-0"
                key={model.id}
                ref={modelReorderAnimation.itemRef(model.id)}
              >
                <span className="min-w-0 truncate font-mono text-sm">{model.name}</span>
                <Toggle
                  aria-label={`Enable ${model.name}`}
                  checked={model.enabled}
                  onCheckedChange={(enabled) => {
                    modelReorderAnimation.capture()
                    void toggleModel(model, enabled)
                  }}
                />
              </div>
            ))
          )
        ) : (
          <Empty className="border bg-surface-primary/60 py-8">
            <EmptyHeader>
              <EmptyMedia variant="icon">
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
