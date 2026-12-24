import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Spinner,
  Toggle
} from '@mico/ui'
import { formatModelSummary, modelSummaryParts } from '@renderer/components/providers/model-summary'
import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import { useListReorderAnimation } from '@renderer/hooks/use-list-reorder-animation'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { ModelProvider, ProviderConfiguration } from '@shared/data/schemas/provider'
import { DownloadIcon, PlusIcon, SearchIcon, SlidersHorizontalIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsRowsSkeleton, SettingsSectionCard } from '../settings-shell'
import { ModelDialog, type ModelEditor } from './model-dialog'

const INITIAL_VISIBLE_MODELS = 8

type ProviderStatus = { kind: 'error' | 'success'; message: string } | null

function ProviderModelsSection({
  isCustomProvider,
  onFetchStart,
  onStatusChange,
  providerConfiguration,
  providerId,
  providerLabel
}: {
  isCustomProvider: boolean
  onFetchStart: () => void
  onStatusChange: (status: ProviderStatus) => void
  providerConfiguration: ProviderConfiguration
  providerId: ModelProvider
  providerLabel: string
}): React.JSX.Element {
  const { syncModels, toggleModel } = useProviderLibraryActions()
  const { library } = useProviderLibraryState()
  const [isFetchingModels, setIsFetchingModels] = React.useState(false)
  const [modelsSearch, setModelsSearch] = React.useState('')
  const [showAllModels, setShowAllModels] = React.useState(false)
  const [editor, setEditor] = React.useState<ModelEditor | null>(null)
  const models = library.models.filter((model) => model.providerId === providerId)
  const hasModels = models.length > 0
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
  const canCollapseModels = !query && sortedModels.length > INITIAL_VISIBLE_MODELS
  const visibleModels =
    canCollapseModels && !showAllModels
      ? sortedModels.slice(0, INITIAL_VISIBLE_MODELS)
      : sortedModels
  const modelOrderKey = visibleModels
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
        hasModels ? (
          <>
            {isCustomProvider ? (
              <Button
                aria-label={`Add ${providerLabel} model`}
                disabled={isFetchingModels}
                ink={false}
                onClick={(event) => setEditor({ trigger: event.currentTarget })}
                size="sm"
                type="button"
                variant="outline"
              >
                <PlusIcon aria-hidden="true" />
                Add model
              </Button>
            ) : null}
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
              {isFetchingModels ? 'Fetching…' : 'Fetch models'}
            </Button>
          </>
        ) : undefined
      }
      contentClassName="overflow-hidden"
      headingId="models-heading"
      headingLevel="h3"
      padded={false}
      title="Models"
    >
      {hasModels ? (
        <div className="border-b border-border-hairline bg-surface-well px-4 py-3">
          <InputGroup className="border-border-subtle bg-surface-primary shadow-none" ink={false}>
            <InputGroupAddon>
              <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label={`Search ${providerLabel} models`}
              className="[&::-webkit-search-cancel-button]:appearance-none"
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
      ) : null}
      <div
        aria-label={`${providerLabel} fetched models`}
        className={
          !isFetchingModels && hasModels && visibleModels.length > 0
            ? 'divide-y divide-border-hairline'
            : undefined
        }
      >
        {isFetchingModels ? (
          <SettingsRowsSkeleton label="Loading models" rows={4} />
        ) : hasModels ? (
          visibleModels.length === 0 ? (
            <Empty className="rounded-none border-0 bg-transparent py-8" ink={false}>
              <EmptyHeader>
                <EmptyTitle>No matching models</EmptyTitle>
                <EmptyDescription>No models match your search.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              {visibleModels.map((model) => {
                const summaryParts = modelSummaryParts(model)
                return (
                  <div
                    className="group/model flex cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-[background-color] duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none"
                    key={model.id}
                    onClick={(event) => {
                      if (window.getSelection()?.toString()) return
                      if (
                        event.target instanceof Element &&
                        event.target.closest('button, [role="switch"]')
                      ) {
                        return
                      }
                      const editButton = event.currentTarget.querySelector<HTMLButtonElement>(
                        '[data-slot="model-edit-trigger"]'
                      )
                      setEditor({ model, trigger: editButton ?? undefined })
                    }}
                    ref={modelReorderAnimation.itemRef(model.id)}
                  >
                    <div className="min-w-0 flex-1">
                      <div
                        className={`truncate text-[13px] font-medium ${
                          model.enabled ? 'text-text-primary' : 'text-text-secondary'
                        }`}
                        title={model.name}
                      >
                        {model.name}
                      </div>
                      {summaryParts.length > 0 ? (
                        <div
                          className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-text-tertiary tabular-nums"
                          title={formatModelSummary(model)}
                        >
                          {summaryParts.map((part) => (
                            <span className="truncate" key={part}>
                              {part}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <IconTooltipButton
                      className="rounded-lg text-text-tertiary transition-colors group-hover/model:text-text-primary hover:bg-surface-hover hover:text-text-primary"
                      data-slot="model-edit-trigger"
                      icon={<SlidersHorizontalIcon aria-hidden="true" />}
                      ink={false}
                      label={`Edit ${model.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        setEditor({ model, trigger: event.currentTarget })
                      }}
                      size="icon-sm"
                      variant="ghost"
                    />
                    <div onClick={(event) => event.stopPropagation()}>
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
                  </div>
                )
              })}
              {canCollapseModels ? (
                <div className="flex items-center justify-center px-4 py-2">
                  <Button
                    ink={false}
                    onClick={() => setShowAllModels((expanded) => !expanded)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {showAllModels ? 'Show fewer' : `Show all ${sortedModels.length} models`}
                  </Button>
                </div>
              ) : null}
            </>
          )
        ) : (
          <Empty className="rounded-none border-0 bg-transparent py-8" ink={false}>
            <EmptyHeader>
              <EmptyTitle>No models yet</EmptyTitle>
              <EmptyDescription>
                {isCustomProvider ? (
                  'Add a model by ID or fetch available models from this provider.'
                ) : (
                  <>
                    <a
                      className="font-medium text-brand underline underline-offset-4"
                      href="https://ollama.com/download"
                      rel="noreferrer"
                      target="_blank"
                    >
                      Install Ollama
                    </a>
                    , run{' '}
                    <code className="rounded bg-inline-code px-1.5 py-0.5 font-mono text-[11px] text-text-primary">
                      ollama serve
                    </code>{' '}
                    and{' '}
                    <code className="rounded bg-inline-code px-1.5 py-0.5 font-mono text-[11px] text-text-primary">
                      ollama pull llama3.2
                    </code>
                    , then fetch your local models.
                  </>
                )}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              {isCustomProvider ? (
                <Button
                  aria-label={`Add ${providerLabel} model`}
                  disabled={isFetchingModels}
                  ink={false}
                  onClick={(event) => setEditor({ trigger: event.currentTarget })}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <PlusIcon aria-hidden="true" />
                  Add model
                </Button>
              ) : null}
              <Button
                aria-label={`Fetch ${providerLabel} models`}
                disabled={isFetchingModels}
                ink={false}
                onClick={() => void fetchModels()}
                size="sm"
                type="button"
                variant="outline"
              >
                <DownloadIcon aria-hidden="true" />
                Fetch models
              </Button>
            </EmptyContent>
          </Empty>
        )}
      </div>
      {editor ? (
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
            if (!editor.model) setModelsSearch('')
          }}
        />
      ) : null}
    </SettingsSectionCard>
  )
}

export { ProviderModelsSection }
