import type {
  CustomProvider,
  ModelEntry,
  ModelProvider,
  ProviderLibrary as PersistedProviderLibrary,
  ProviderSecretHeader
} from '@shared/data/schemas/provider'
import type { AddModelRequest, DiscoveredModel } from '@shared/ipc/schemas/providers'
import * as React from 'react'

import { useAutosaveQueue } from './use-autosave-queue'

type ProviderEndpointDraft = {
  apiKey: string
  apiKeySecretId?: string
  baseUrl: string
  enabled: boolean
  headers?: Record<string, string>
  secretHeaders?: ProviderSecretHeader[]
}
type CatalogModel = {
  parameters?: ModelEntry['parameters']
  capabilities?: ModelEntry['capabilities']
  pricing?: ModelEntry['pricing']
  enabled: boolean
  manual?: boolean
  id: string
  modelId: string
  name: string
  providerId: ModelProvider
}
type ProviderCatalog = {
  configurations: Record<ModelProvider, ProviderEndpointDraft>
  customProviders: CustomProvider[]
  enabledProviderIds: ModelProvider[]
  enabledModelIds: string[]
  models: CatalogModel[]
  selectedModelId: string | null
  selectedProviderId: ModelProvider | null
}
type ModelEntryUpdates = {
  displayName?: ModelEntry['displayName']
  parameters?: ModelEntry['parameters']
  capabilities?: ModelEntry['capabilities']
  pricing?: ModelEntry['pricing']
}
type ProviderLibraryActions = {
  addCustomProvider: (provider: Omit<CustomProvider, 'id'>) => Promise<CustomProvider>
  addModel: (model: AddModelRequest) => Promise<void>
  removeModel: (modelId: string) => Promise<void>
  updateModel: (id: string, updates: ModelEntryUpdates) => Promise<void>
  commitProviderDrafts: () => Promise<void>
  retryLoad: () => void
  flushLibrary: () => Promise<void>
  removeCustomProvider: (providerId: ModelProvider) => Promise<void>
  selectModel: (modelId: string) => Promise<void>
  selectProvider: (providerId: ModelProvider | null) => Promise<void>
  setModelsEnabled: (updates: ReadonlyArray<{ id: string; enabled: boolean }>) => Promise<void>
  syncModels: (
    providerId: ModelProvider,
    models: DiscoveredModel[],
    isCurrent?: () => boolean
  ) => Promise<void>
  toggleModel: (model: CatalogModel, enabled: boolean) => Promise<void>
  updateConfiguration: (providerId: ModelProvider, configuration: ProviderEndpointDraft) => void
  updateCustomProvider: (
    providerId: ModelProvider,
    updates: Partial<Omit<CustomProvider, 'id'>>
  ) => void
}
type ProviderLibraryState = {
  isLoaded: boolean
  /** Copy shown when the initial catalog load fails; null once loaded. */
  loadError: string | null
  saveError: string | null
  library: ProviderCatalog
}

const configurationSaveDelay = 150
const initialLibrary: PersistedProviderLibrary = {
  configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: false }],
  customProviders: [],
  enabledProviderIds: [],
  models: [],
  selectedModelId: null,
  selectedProviderId: null
}
/**
 * The one derivation from the persisted shape to the catalog view the UI
 * consumes. Mutations happen on the persisted state, so the catalog can never
 * drift into a shape that saveLibrary would not accept back.
 */
function toProviderCatalog(next: PersistedProviderLibrary): ProviderCatalog {
  const builtinOllama = next.configurations.find(({ provider }) => provider === 'ollama')
  const configurations: ProviderCatalog['configurations'] = {
    ollama: {
      apiKey: '',
      baseUrl: builtinOllama?.baseUrl ?? 'http://localhost:11434',
      enabled: builtinOllama?.enabled ?? false,
      headers: builtinOllama?.headers,
      secretHeaders: builtinOllama?.secretHeaders
    }
  }
  for (const provider of next.customProviders) {
    configurations[provider.id] = {
      apiKey: provider.apiKey ?? '',
      apiKeySecretId: provider.apiKeySecretId,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled ?? false,
      headers: provider.headers,
      secretHeaders: provider.secretHeaders
    }
  }
  return {
    configurations,
    customProviders: next.customProviders,
    enabledProviderIds: next.enabledProviderIds ?? [
      ...next.configurations.filter(({ enabled }) => enabled).map(({ provider }) => provider),
      ...next.customProviders.filter(({ enabled }) => enabled).map(({ id }) => id)
    ],
    models: next.models.map(
      ({
        displayName,
        enabled,
        manual,
        id,
        modelId,
        provider,
        parameters,
        capabilities,
        pricing
      }) => {
        const entry: CatalogModel = {
          enabled,
          manual,
          id,
          modelId,
          parameters,
          name: displayName || modelId,
          providerId: provider
        }
        if (capabilities !== undefined) entry.capabilities = capabilities
        if (pricing !== undefined) entry.pricing = pricing
        return entry
      }
    ),
    enabledModelIds: next.models.filter(({ enabled }) => enabled).map(({ id }) => id),
    selectedModelId: next.selectedModelId ?? null,
    selectedProviderId: next.selectedProviderId ?? null
  }
}
const unavailable = async (): Promise<never> => {
  throw new Error('Provider library is unavailable.')
}
const ProviderLibraryActionsContext = React.createContext<ProviderLibraryActions>({
  addCustomProvider: unavailable,
  addModel: async () => undefined,
  removeModel: unavailable,
  updateModel: unavailable,
  commitProviderDrafts: async () => undefined,
  retryLoad: () => undefined,
  flushLibrary: async () => undefined,
  removeCustomProvider: unavailable,
  selectModel: async () => undefined,
  selectProvider: async () => undefined,
  setModelsEnabled: unavailable,
  syncModels: unavailable,
  toggleModel: unavailable,
  updateConfiguration: () => undefined,
  updateCustomProvider: () => undefined
})
const ProviderLibraryStateContext = React.createContext<ProviderLibraryState>({
  isLoaded: false,
  loadError: null,
  saveError: null,
  library: toProviderCatalog(initialLibrary)
})
function ProviderLibraryProvider({ children }: React.PropsWithChildren): React.JSX.Element {
  const [library, setLibrary] = React.useState(initialLibrary)
  const [isLoaded, setIsLoaded] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [saveError, setSaveError] = React.useState<string | null>(null)
  const libraryRef = React.useRef(library)
  React.useLayoutEffect(() => {
    libraryRef.current = library
  }, [library])
  const isLibraryLoaded = React.useRef(false)

  const refreshRevision = React.useRef(0)
  const [loadAttempt, retryLoad] = React.useReducer((value: number) => value + 1, 0)
  const structuralQueue = React.useRef<Promise<unknown>>(Promise.resolve())
  const modelMutation = React.useRef<Promise<void> | null>(null)
  const hasUnreconciledModels = React.useRef(false)
  const modelReconciliation = React.useRef<Promise<void> | null>(null)
  const reconcileModels = React.useCallback(async (): Promise<void> => {
    if (!hasUnreconciledModels.current) return
    if (!modelReconciliation.current) {
      modelReconciliation.current = (async (): Promise<void> => {
        const next = await window.api.providers.getLibrary()
        // Model actions are serialized; only provider fields and provider
        // selection can change locally while this authoritative catalog loads.
        libraryRef.current = {
          ...libraryRef.current,
          models: next.models,
          selectedModelId: next.selectedModelId
        }
        setLibrary(libraryRef.current)
        hasUnreconciledModels.current = false
      })()
    }
    try {
      await modelReconciliation.current
    } finally {
      modelReconciliation.current = null
    }
  }, [])

  const autosave = useAutosaveQueue({
    delayMs: configurationSaveDelay,
    save: async (atRevision) => {
      if (!isLibraryLoaded.current) return false
      let saved: PersistedProviderLibrary
      try {
        // A failed catalog read leaves reconciliation pending for the next save.
        await modelMutation.current
        await reconcileModels()
        saved = await window.api.providers.saveLibrary(libraryRef.current)
        setSaveError(null)
      } catch (error) {
        setSaveError(
          'Could not save provider settings. Your edits are still here. Retry saving before closing Mico.'
        )
        throw error
      }
      if (autosave.revision() !== atRevision) return true
      // Local state is already the snapshot's source, so only main's
      // selection sanitization is absorbed back — never the whole snapshot.
      libraryRef.current = {
        ...libraryRef.current,
        selectedModelId: saved.selectedModelId,
        selectedProviderId: saved.selectedProviderId
      }
      setLibrary(libraryRef.current)
      return true
    }
  })

  const editLibrary = React.useCallback(
    (updater: (current: PersistedProviderLibrary) => PersistedProviderLibrary): void => {
      // Keep the ref in sync synchronously: a flush that lands before React
      // commits must save and absorb the latest edits, not the last commit.
      libraryRef.current = updater(libraryRef.current)
      setLibrary(libraryRef.current)
      autosave.schedule()
    },
    [autosave]
  )
  const commitProviderDrafts = React.useCallback(async (): Promise<void> => {
    await structuralQueue.current.catch(() => undefined)
    await reconcileModels()
    await autosave.settle()
  }, [autosave, reconcileModels])
  const mutateStructure = React.useCallback(
    <T,>(mutate: () => T | Promise<T>): Promise<T> => {
      const task = structuralQueue.current
        .catch(() => undefined)
        .then(async () => {
          await reconcileModels()
          await autosave.settle()
          return mutate()
        })
      // Reserve the queue before yielding so concurrent actions cannot pass
      // the same draft commit and then replace one another's catalog changes.
      structuralQueue.current = task
      return task
    },
    [autosave, reconcileModels]
  )
  const mutateModels = React.useCallback(
    async (mutate: () => Promise<void>): Promise<void> => {
      const task = (async (): Promise<void> => {
        await mutate()
        hasUnreconciledModels.current = true
        await reconcileModels()
      })()
      modelMutation.current = task
      try {
        await task
      } finally {
        modelMutation.current = null
      }
    },
    [reconcileModels]
  )
  const flushLibrary = React.useCallback(async (): Promise<void> => {
    await autosave.flush()
  }, [autosave])

  React.useEffect(
    () =>
      window.api.windowControls.onProviderDraftFlush(async () => {
        await commitProviderDrafts()
      }),
    [commitProviderDrafts]
  )

  React.useEffect(
    () => () => {
      // Strict Mode also runs cleanup during hydration; an unloaded or clean draft must never replace persisted data.
      void commitProviderDrafts().catch(() => undefined)
    },
    [commitProviderDrafts]
  )
  React.useEffect(() => {
    if (isLibraryLoaded.current) return
    let isActive = true
    void (async (): Promise<void> => {
      const revision = ++refreshRevision.current
      try {
        const next = await window.api.providers.getLibrary()
        if (!isActive || revision !== refreshRevision.current) return
        // Sync the ref before marking the library loaded so immediate edits/flushes see the loaded snapshot.
        libraryRef.current = next
        setLibrary(next)
        isLibraryLoaded.current = true
        setIsLoaded(true)
        setLoadError(null)
      } catch {
        if (isActive && revision === refreshRevision.current)
          setLoadError(
            'Could not load providers. Check that your keychain is unlocked and retry in Providers.'
          )
      }
    })()
    return () => {
      isActive = false
    }
  }, [loadAttempt])

  const updateConfiguration = React.useCallback(
    (providerId: ModelProvider, configuration: ProviderEndpointDraft): void => {
      editLibrary((current) => ({
        ...current,
        configurations: current.configurations.map((entry) => {
          if (entry.provider !== providerId) return entry
          const nextEntry = {
            ...entry,
            baseUrl: configuration.baseUrl,
            enabled: configuration.enabled
          }
          if (configuration.headers !== undefined) {
            if (Object.keys(configuration.headers).length > 0) {
              nextEntry.headers = configuration.headers
            } else {
              delete nextEntry.headers
            }
          }
          if (configuration.secretHeaders !== undefined) {
            if (configuration.secretHeaders.length > 0) {
              nextEntry.secretHeaders = configuration.secretHeaders
            } else {
              delete nextEntry.secretHeaders
            }
          }
          return nextEntry
        }),
        customProviders: current.customProviders.map((provider) =>
          provider.id === providerId
            ? { ...provider, baseUrl: configuration.baseUrl, enabled: configuration.enabled }
            : provider
        ),
        enabledProviderIds: configuration.enabled
          ? [...new Set([...current.enabledProviderIds, providerId])]
          : current.enabledProviderIds.filter((id) => id !== providerId)
      }))
    },
    [editLibrary]
  )
  const addCustomProvider = React.useCallback(
    (provider: Omit<CustomProvider, 'id'>) =>
      mutateStructure(() => {
        const customProvider = { ...provider, id: crypto.randomUUID() }
        editLibrary((current) => ({
          ...current,
          customProviders: [...current.customProviders, customProvider],
          enabledProviderIds: customProvider.enabled
            ? [...new Set([...current.enabledProviderIds, customProvider.id])]
            : current.enabledProviderIds
        }))
        return customProvider
      }),
    [mutateStructure, editLibrary]
  )
  const addModel = React.useCallback(
    (model: AddModelRequest) =>
      mutateStructure(() =>
        mutateModels(async () => {
          await window.api.providers.addModel(model)
        })
      ),
    [mutateStructure, mutateModels]
  )
  const removeModel = React.useCallback(
    (modelId: string) =>
      mutateStructure(async () => {
        editLibrary((current) => ({
          ...current,
          models: current.models.filter((item) => item.id !== modelId),
          selectedModelId: current.selectedModelId === modelId ? null : current.selectedModelId
        }))
        await autosave.flush()
      }),
    [autosave, mutateStructure, editLibrary]
  )
  const updateModel = React.useCallback<ProviderLibraryActions['updateModel']>(
    (id, updates) =>
      mutateStructure(async () => {
        editLibrary((current) => ({
          ...current,
          models: current.models.map((item) => {
            if (item.id !== id) return item
            const next: ModelEntry = { ...item }
            if (updates.displayName !== undefined) next.displayName = updates.displayName
            if ('parameters' in updates) {
              if (updates.parameters === undefined) delete next.parameters
              else next.parameters = updates.parameters
            }
            if ('capabilities' in updates) {
              if (updates.capabilities === undefined) delete next.capabilities
              else next.capabilities = updates.capabilities
            }
            if ('pricing' in updates) {
              if (updates.pricing === undefined) delete next.pricing
              else next.pricing = updates.pricing
            }
            return next
          })
        }))
        await autosave.flush()
      }),
    [autosave, mutateStructure, editLibrary]
  )
  const syncModels = React.useCallback(
    (providerId: ModelProvider, models: DiscoveredModel[], isCurrent?: () => boolean) =>
      mutateStructure(async () => {
        // Recheck after older edits have drained, immediately before the destructive sync.
        if (isCurrent && !isCurrent()) return
        await mutateModels(() => window.api.providers.syncModels({ provider: providerId, models }))
      }),
    [mutateStructure, mutateModels]
  )
  const updateCustomProvider = React.useCallback(
    (providerId: ModelProvider, updates: Partial<Omit<CustomProvider, 'id'>>) => {
      editLibrary((current) => {
        const customProviders = current.customProviders.map((item) => {
          if (item.id !== providerId) return item
          const merged: CustomProvider = { ...item, ...updates }
          if (updates.apiKeySecretId) {
            delete merged.apiKey
          } else if (updates.apiKey) {
            delete merged.apiKeySecretId
          }
          return merged
        })
        const enabled = customProviders.find(({ id }) => id === providerId)?.enabled
        return {
          ...current,
          customProviders,
          enabledProviderIds: enabled
            ? [...new Set([...current.enabledProviderIds, providerId])]
            : current.enabledProviderIds.filter((id) => id !== providerId)
        }
      })
    },
    [editLibrary]
  )
  const toggleModel = React.useCallback(
    (model: CatalogModel, enabled: boolean) =>
      mutateStructure(() => {
        editLibrary((current) => ({
          ...current,
          models: current.models.map((item) => (item.id === model.id ? { ...item, enabled } : item))
        }))
      }),
    [mutateStructure, editLibrary]
  )
  const setModelsEnabled = React.useCallback(
    (updates: ReadonlyArray<{ id: string; enabled: boolean }>) =>
      mutateStructure(() => {
        if (updates.length === 0) return
        const byId = new Map(updates.map((entry) => [entry.id, entry.enabled]))
        editLibrary((current) => ({
          ...current,
          models: current.models.map((item) => {
            const nextEnabled = byId.get(item.id)
            return nextEnabled === undefined ? item : { ...item, enabled: nextEnabled }
          })
        }))
      }),
    [mutateStructure, editLibrary]
  )
  const removeCustomProvider = React.useCallback(
    (providerId: ModelProvider) =>
      mutateStructure(() => {
        // Selection cleanup is main's invariant: saveLibrary sanitizes a
        // selection this removal invalidated, and the saved snapshot refreshes
        // the local state.
        editLibrary((current) => ({
          ...current,
          customProviders: current.customProviders.filter((provider) => provider.id !== providerId),
          models: current.models.filter((model) => model.provider !== providerId)
        }))
      }),
    [mutateStructure, editLibrary]
  )
  const selectModel = React.useCallback(
    (modelId: string) =>
      mutateStructure(async () => {
        editLibrary((current) => ({ ...current, selectedModelId: modelId }))
        // Selecting a model is a committed action: the composer's send path
        // resolves the selection in main, so a debounced save would let a fast
        // send start a turn before the selection is persisted.
        await autosave.flush()
      }),
    [autosave, mutateStructure, editLibrary]
  )
  const selectProvider = React.useCallback(
    async (providerId: ModelProvider | null) => {
      editLibrary((current) => ({ ...current, selectedProviderId: providerId }))
      await commitProviderDrafts()
    },
    [commitProviderDrafts, editLibrary]
  )
  const catalog = React.useMemo(() => toProviderCatalog(library), [library])
  const actions = React.useMemo(
    () => ({
      addCustomProvider,
      addModel,
      removeModel,
      updateModel,
      commitProviderDrafts,
      retryLoad,
      flushLibrary,
      removeCustomProvider,
      selectModel,
      selectProvider,
      setModelsEnabled,
      syncModels,
      toggleModel,
      updateConfiguration,
      updateCustomProvider
    }),
    [
      addCustomProvider,
      addModel,
      removeModel,
      updateModel,
      commitProviderDrafts,
      flushLibrary,
      removeCustomProvider,
      selectModel,
      selectProvider,
      setModelsEnabled,
      syncModels,
      toggleModel,
      updateConfiguration,
      updateCustomProvider
    ]
  )
  const state = React.useMemo(
    () => ({ isLoaded, loadError, saveError, library: catalog }),
    [isLoaded, loadError, saveError, catalog]
  )
  return (
    <ProviderLibraryActionsContext value={actions}>
      <ProviderLibraryStateContext value={state}>{children}</ProviderLibraryStateContext>
    </ProviderLibraryActionsContext>
  )
}
function useProviderLibraryActions(): ProviderLibraryActions {
  return React.useContext(ProviderLibraryActionsContext)
}
function useProviderLibraryState(): ProviderLibraryState {
  return React.useContext(ProviderLibraryStateContext)
}

export {
  type CatalogModel,
  type ProviderCatalog,
  type ProviderEndpointDraft,
  ProviderLibraryProvider,
  useProviderLibraryActions,
  useProviderLibraryState
}
