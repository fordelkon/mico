import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  IconTooltipButton,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Spinner,
  Toggle
} from '@mico/ui'
import { modelSummary } from '@renderer/components/providers/model-summary'
import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import { useListReorderAnimation } from '@renderer/hooks/use-list-reorder-animation'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { ModelProvider, ProviderConfiguration } from '@shared/data/schemas/provider'
import {
  CpuIcon,
  DownloadIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

import { SettingsSectionCard } from '../settings-shell'
import { ModelDialog, type ModelEditor } from './model-dialog'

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
  const { syncModels, toggleModel } = useProviderLibraryActions()
  const { library } = useProviderLibraryState()
  const [hasFetchedModels, setHasFetchedModels] = React.useState(false)
  const [isFetchingModels, setIsFetchingModels] = React.useState(false)
  const [modelsSearch, setModelsSearch] = React.useState('')
  const [editor, setEditor] = React.useState<ModelEditor | null>(null)
  const models = library.models.filter((model) => model.providerId === providerId)
  const hasModels = hasFetchedModels || models.length > 0
  const query = modelsSearch.trim().toLowerCase()
  const filteredModels = models.filter(
    (model) =>
      model.name.toLowerCase().includes(query) || model.modelId.toLowerCase().includes(query)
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
      const manualCount = models.filter((model) => model.manual).length
      await syncModels(providerId, discoveredModels)
      setHasFetchedModels(true)
      onModelsFetched()
      if (manualCount > 0) {
        onStatusChange({
          kind: 'success',
          message: `Synced ${discoveredModels.length} ${discoveredModels.length === 1 ? 'model' : 'models'} (${manualCount} manual ${manualCount === 1 ? 'entry' : 'entries'} kept).`
        })
      }
    } catch (error) {
      onStatusChange({
        kind: 'error',
        message: error instanceof Error ? error.message : 'The provider returned an unknown error.'
      })
    } finally {
      setIsFetchingModels(false)
    }
  }

  return (
    <SettingsSectionCard
      action={
        <>
          {isCustomProvider && (
            <Button
              aria-label={`Add ${providerLabel} model`}
              disabled={isFetchingModels}
              ink={false}
              onClick={(event) => setEditor({ trigger: event.currentTarget })}
              size="sm"
              type="button"
              variant="outline"
            >
              <PlusIcon aria-hidden="true" /> Add model
            </Button>
          )}
          <Button
            aria-label={`Fetch ${providerLabel} models`}
            disabled={isFetchingModels}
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
        </>
      }
      contentClassName="overflow-hidden"
      headingId="models-heading"
      headingLevel="h3"
      icon={<CpuIcon />}
      padded={false}
      title={
        <span className="inline-flex items-center gap-2">
          <span>Models</span>
          {models.length > 0 ? (
            <Badge
              className="border-border-hairline bg-surface-well font-mono text-[11px] text-text-secondary tabular-nums"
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
      <div className="border-b border-border-hairline bg-surface-well px-4 py-3">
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
          {modelsSearch ? (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                aria-label="Clear search"
                onClick={() => setModelsSearch('')}
                size="icon-xs"
              >
                <XIcon aria-hidden="true" className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      </div>
      <div
        aria-label={`${providerLabel} fetched models`}
        className={
          hasModels && filteredModels.length > 0
            ? 'max-h-56 divide-y divide-border-hairline overflow-y-auto'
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
                  className="size-9 rounded-lg border border-border-hairline bg-surface-well text-text-tertiary"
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
                className="flex items-center justify-between gap-3 px-4 py-3 transition-[background-color] duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none"
                key={model.id}
                ref={modelReorderAnimation.itemRef(model.id)}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={
                        model.enabled
                          ? 'truncate text-[13px] font-medium text-text-primary'
                          : 'truncate text-[13px] text-text-secondary'
                      }
                      title={model.name}
                    >
                      {model.name}
                    </span>
                    {model.manual ? (
                      <Badge
                        className="shrink-0 font-normal text-text-secondary"
                        ink={false}
                        size="sm"
                        variant="secondary"
                      >
                        Manual
                      </Badge>
                    ) : null}
                  </div>
                  <div
                    className="mt-0.5 truncate text-xs text-text-tertiary tabular-nums"
                    title={modelSummary(model)}
                  >
                    {modelSummary(model)}
                  </div>
                </div>
                <IconTooltipButton
                  className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  icon={<SlidersHorizontalIcon aria-hidden="true" />}
                  label={`Edit ${model.name}`}
                  size="icon-sm"
                  variant="ghost"
                  ink={false}
                  onClick={(event) => setEditor({ model, trigger: event.currentTarget })}
                />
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
                className="size-9 rounded-lg border border-border-hairline bg-surface-well text-text-tertiary"
                ink={false}
                variant="icon"
              >
                <DownloadIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No models yet</EmptyTitle>
              <EmptyDescription>
                {isCustomProvider
                  ? 'Add a model by ID or fetch the provider list.'
                  : 'Fetch models to get started.'}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
      {editor && (
        <ModelDialog
          editor={editor}
          models={models}
          providerId={providerId}
          providerLabel={providerLabel}
          protocol={providerConfiguration.provider}
          onClose={() => setEditor(null)}
          onSaved={() => {
            setEditor(null)
            onFetchStart()
            onModelsFetched()
            if (!editor.model) setModelsSearch('')
          }}
        />
      )}
    </SettingsSectionCard>
  )
}

export { ProviderModelsSection }
