import {
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Spinner
} from '@mico/ui'
import { desktopApi } from '@renderer/api'
import { hasCustomSamplingOrAdvancedParams } from '@renderer/components/providers/model-summary'
import {
  type CatalogModel,
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { ModelProvider, ProviderConfiguration } from '@shared/data/schemas/provider'
import { DownloadIcon, PlusIcon, SearchIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { settingsEntityListClass } from '../settings-controls'
import { SettingsRowsSkeleton, SettingsSectionCard } from '../settings-shell'
import { ModelDialog, type ModelEditor } from './model-dialog'
import { ProviderModelRow } from './provider-model-row'

const INITIAL_VISIBLE_MODELS = 8

type ModelFilter = 'all' | 'enabled' | 'tuned' | 'reasoning' | 'tools' | 'vision'

const MODEL_FILTER_OPTIONS: ReadonlyArray<{ value: ModelFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'enabled', label: 'Enabled' },
  { value: 'tuned', label: 'Tuned' },
  { value: 'reasoning', label: 'Reasoning' },
  { value: 'tools', label: 'Tools' },
  { value: 'vision', label: 'Vision' }
]

type ProviderStatus = { kind: 'error' | 'success'; message: string } | null

const ProviderModelsSection = React.memo(function ProviderModelsSection({
  isCustomProvider,
  onFetchStart,
  onStatusChange,
  protocol,
  providerConfiguration,
  providerId,
  providerLabel
}: {
  isCustomProvider: boolean
  onFetchStart: () => void
  onStatusChange: (status: ProviderStatus) => void
  protocol: ProviderConfiguration['provider']
  providerConfiguration: ProviderConfiguration | null
  providerId: ModelProvider
  providerLabel: string
}): React.JSX.Element {
  const { selectModel, setModelsEnabled, syncModels, toggleModel } = useProviderLibraryActions()
  const { library } = useProviderLibraryState()
  const [fetchingConfiguration, setFetchingConfiguration] =
    React.useState<ProviderConfiguration | null>(null)
  const isFetchingModels =
    fetchingConfiguration !== null && fetchingConfiguration === providerConfiguration
  const discoveryRevision = React.useRef(0)
  React.useLayoutEffect(() => {
    return () => {
      discoveryRevision.current += 1
    }
  }, [providerId, providerConfiguration])
  const [modelsSearch, setModelsSearch] = React.useState('')
  const [modelFilter, setModelFilter] = React.useState<ModelFilter>('all')
  const [showAllModels, setShowAllModels] = React.useState(false)
  const [editor, setEditor] = React.useState<ModelEditor | null>(null)

  const models = React.useMemo(
    () => library.models.filter((model) => model.providerId === providerId),
    [library.models, providerId]
  )

  // Alma-style frozen enabled-first sort snapshot per provider open: toggling models
  // on/off never jumps rows out from under the pointer until the provider is reopened.
  const [sortSnapshot, setSortSnapshot] = React.useState(() => ({
    providerId,
    enabledModelIds: library.enabledModelIds
  }))
  const activeEnabledSnapshot =
    sortSnapshot.providerId === providerId ? sortSnapshot.enabledModelIds : library.enabledModelIds
  if (sortSnapshot.providerId !== providerId) {
    setSortSnapshot({ providerId, enabledModelIds: library.enabledModelIds })
  }

  const hasModels = models.length > 0
  const enabledCount = React.useMemo(
    () => models.reduce((count, model) => (model.enabled ? count + 1 : count), 0),
    [models]
  )
  const query = modelsSearch.trim().toLowerCase()
  const filteredModels = React.useMemo(
    () =>
      models.filter((model) => {
        if (modelFilter === 'enabled' && !model.enabled) return false
        if (modelFilter === 'tuned' && !hasCustomSamplingOrAdvancedParams(model)) return false
        if (modelFilter === 'reasoning' && model.capabilities?.reasoning !== true) return false
        if (modelFilter === 'tools' && model.capabilities?.toolCalling !== true) return false
        if (modelFilter === 'vision' && model.capabilities?.vision !== true) return false
        if (
          query &&
          !model.name.toLowerCase().includes(query) &&
          !model.modelId.toLowerCase().includes(query)
        ) {
          return false
        }
        return true
      }),
    [modelFilter, models, query]
  )

  const orderedModels = React.useMemo(
    () => sortByEnabledOrder(filteredModels, activeEnabledSnapshot, (model) => model.id),
    [activeEnabledSnapshot, filteredModels]
  )

  const providerEnabled = library.enabledProviderIds.includes(providerId)

  const handleEditModel = React.useCallback(
    (model: CatalogModel, trigger?: HTMLButtonElement): void => {
      setEditor({ model, trigger })
    },
    []
  )
  const handleSelectDefaultModel = React.useCallback(
    (modelId: string): void => {
      void selectModel(modelId)
    },
    [selectModel]
  )
  const handleToggleModel = React.useCallback(
    (model: CatalogModel, enabled: boolean): void => {
      void toggleModel(model, enabled)
    },
    [toggleModel]
  )

  const canCollapseModels =
    !query && modelFilter === 'all' && orderedModels.length > INITIAL_VISIBLE_MODELS
  const visibleModels =
    canCollapseModels && !showAllModels
      ? orderedModels.slice(0, INITIAL_VISIBLE_MODELS)
      : orderedModels

  const selectAllFiltered = (): void => {
    const updates = filteredModels
      .filter((model) => !model.enabled)
      .map((model) => ({ id: model.id, enabled: true }))
    if (updates.length > 0) void setModelsEnabled(updates)
  }

  const invertFiltered = (): void => {
    const updates = filteredModels.map((model) => ({ id: model.id, enabled: !model.enabled }))
    if (updates.length > 0) void setModelsEnabled(updates)
  }

  const fetchModels = async (): Promise<void> => {
    if (!providerConfiguration) return
    const revision = ++discoveryRevision.current
    const isCurrent = (): boolean => revision === discoveryRevision.current
    setFetchingConfiguration(providerConfiguration)
    onFetchStart()

    try {
      const discoveredModels = await desktopApi.providers.discoverModels(providerConfiguration)
      if (!isCurrent()) return
      const manualCount = models.filter((model) => model.manual).length
      await syncModels(providerId, discoveredModels, isCurrent)
      if (isCurrent() && manualCount > 0) {
        onStatusChange({
          kind: 'success',
          message: `Synced ${discoveredModels.length} ${discoveredModels.length === 1 ? 'model' : 'models'} (${manualCount} manual ${manualCount === 1 ? 'entry' : 'entries'} kept).`
        })
      }
    } catch (error) {
      if (!isCurrent()) return
      onStatusChange({
        kind: 'error',
        message: cleanIpcMessage(error, 'The provider returned an unknown error.')
      })
    } finally {
      if (isCurrent()) setFetchingConfiguration(null)
    }
  }

  return (
    <SettingsSectionCard
      action={
        hasModels ? (
          <>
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
            <Button
              aria-label={`Fetch ${providerLabel} models`}
              data-settings-hit="providers-test"
              disabled={!providerConfiguration || isFetchingModels}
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
      anchorId="settings-providers-models"
      contentClassName="overflow-hidden"
      headingId="models-heading"
      headingLevel="h3"
      padded={false}
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <span>Models</span>
          {hasModels ? (
            <Badge className="font-normal tabular-nums" ink={false} size="sm" variant="secondary">
              {enabledCount} enabled / {models.length} {models.length === 1 ? 'model' : 'models'}
            </Badge>
          ) : null}
        </span>
      }
    >
      {hasModels ? (
        <div className="space-y-2.5 border-b border-border-hairline bg-surface-well px-4 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <InputGroup
              className="min-w-0 flex-1 basis-44 border-border-subtle bg-surface-primary shadow-none"
              ink={false}
            >
              <InputGroupAddon>
                <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
              </InputGroupAddon>
              <InputGroupInput
                aria-label={`Search ${providerLabel} models`}
                data-settings-hit="providers-model-params"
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
            {filteredModels.length > 0 ? (
              <div className="flex shrink-0 items-center gap-1 text-xs">
                <Button
                  className="h-7 px-2 text-xs text-text-secondary hover:text-text-primary"
                  ink={false}
                  onClick={selectAllFiltered}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  Select all
                </Button>
                <span aria-hidden="true" className="text-text-tertiary">
                  ·
                </span>
                <Button
                  className="h-7 px-2 text-xs text-text-secondary hover:text-text-primary"
                  ink={false}
                  onClick={invertFiltered}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  Invert
                </Button>
              </div>
            ) : null}
          </div>
          <div
            aria-label={`Filter ${providerLabel} models`}
            className="flex flex-wrap items-center gap-1.5"
            role="group"
          >
            {MODEL_FILTER_OPTIONS.map((option) => {
              const active = modelFilter === option.value
              return (
                <Button
                  aria-pressed={active}
                  className="h-6 rounded-full px-2.5 text-xs"
                  ink={false}
                  key={option.value}
                  onClick={() => setModelFilter(option.value)}
                  size="xs"
                  type="button"
                  variant={active ? 'secondary' : 'outline'}
                >
                  {option.label}
                </Button>
              )
            })}
          </div>
        </div>
      ) : null}
      <div
        aria-label={`${providerLabel} fetched models`}
        className={
          !isFetchingModels && hasModels && visibleModels.length > 0
            ? settingsEntityListClass
            : undefined
        }
      >
        {isFetchingModels ? (
          <SettingsRowsSkeleton label="Loading models" rows={4} />
        ) : hasModels ? (
          visibleModels.length === 0 ? (
            <Empty className="rounded-none border-0 bg-transparent py-8" ink={false}>
              <EmptyHeader>
                <EmptyTitle>
                  {modelFilter !== 'all' && !query
                    ? `No ${modelFilter} models`
                    : 'No matching models'}
                </EmptyTitle>
                <EmptyDescription>
                  {modelFilter === 'enabled' && !query
                    ? 'Enable a model or switch back to All to browse available models.'
                    : modelFilter !== 'all' && !query
                      ? 'No models match this filter yet. Switch back to All to browse every model.'
                      : 'No models match your search.'}
                </EmptyDescription>
              </EmptyHeader>
              {modelFilter !== 'all' && !query ? (
                <EmptyContent>
                  <Button
                    ink={false}
                    onClick={() => setModelFilter('all')}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    Show all models
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          ) : (
            <>
              {visibleModels.map((model) => (
                <ProviderModelRow
                  available={model.enabled && providerEnabled}
                  isDefaultModel={model.id === library.selectedModelId}
                  key={model.id}
                  model={model}
                  onEdit={handleEditModel}
                  onSelectDefault={handleSelectDefaultModel}
                  onToggle={handleToggleModel}
                />
              ))}
              {canCollapseModels ? (
                <div className="flex items-center justify-center px-4 py-2">
                  <Button
                    ink={false}
                    onClick={() => setShowAllModels((expanded) => !expanded)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {showAllModels ? 'Show fewer' : `Show all ${orderedModels.length} models`}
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
                    <code className="inline-block max-w-full rounded bg-inline-code px-1.5 py-0.5 font-mono text-xs text-text-primary">
                      ollama serve
                    </code>{' '}
                    and{' '}
                    <code className="inline-block max-w-full rounded bg-inline-code px-1.5 py-0.5 font-mono text-xs text-text-primary">
                      ollama pull llama3.2
                    </code>
                    , then fetch your local models or add one manually.
                  </>
                )}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              <Button
                aria-label={`Add ${providerLabel} model`}
                data-settings-hit="providers-model-params"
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
              <Button
                aria-label={`Fetch ${providerLabel} models`}
                data-settings-hit="providers-test"
                disabled={!providerConfiguration || isFetchingModels}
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
          onClose={() => setEditor(null)}
          onSaved={() => {
            setEditor(null)
            onFetchStart()
            if (!editor.model) setModelsSearch('')
          }}
          protocol={protocol}
          providerId={providerId}
          providerLabel={providerLabel}
        />
      ) : null}
    </SettingsSectionCard>
  )
})

export { ProviderModelsSection }
