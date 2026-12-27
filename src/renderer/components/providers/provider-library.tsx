import { desktopApi, getDesktopApi } from '@renderer/api'
import type {
  CustomProvider,
  ModelProvider,
  ProviderLibrary as PersistedProviderLibrary
} from '@shared/data/schemas/provider'
import type { AddModelRequest, DiscoveredModel } from '@shared/ipc/schemas/providers'
import * as React from 'react'

import {
  applyAddCustomProvider,
  applyConfigurationUpdate,
  applyRemoveCustomProvider,
  applyRemoveModel,
  applySetModelsEnabled,
  applyUpdateCustomProvider,
  applyUpdateModel,
  type CatalogModel,
  CONFIGURATION_SAVE_DELAY_MS,
  defaultProviderLibraryActions,
  initialLibrary,
  type ProviderCatalog,
  type ProviderEndpointDraft,
  type ProviderLibraryActions,
  type ProviderLibraryState,
  toProviderCatalog
} from './provider-library-model'
import { useAutosaveQueue } from './use-autosave-queue'

const ProviderLibraryActionsContext = React.createContext<ProviderLibraryActions>(
  defaultProviderLibraryActions
)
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
        const next = await desktopApi.providers.getLibrary()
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
    delayMs: CONFIGURATION_SAVE_DELAY_MS,
    save: async (atRevision) => {
      if (!isLibraryLoaded.current) return false
      let saved: PersistedProviderLibrary
      try {
        // A failed catalog read leaves reconciliation pending for the next save.
        await modelMutation.current
        await reconcileModels()
        saved = await desktopApi.providers.saveLibrary(libraryRef.current)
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
      if (
        saved.selectedModelId !== libraryRef.current.selectedModelId ||
        saved.selectedProviderId !== libraryRef.current.selectedProviderId
      ) {
        libraryRef.current = {
          ...libraryRef.current,
          selectedModelId: saved.selectedModelId,
          selectedProviderId: saved.selectedProviderId
        }
        setLibrary(libraryRef.current)
      }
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

  React.useEffect(() => {
    const onProviderDraftFlush = getDesktopApi()?.windowControls?.onProviderDraftFlush
    if (!onProviderDraftFlush) return
    return onProviderDraftFlush(async () => {
      await commitProviderDrafts()
    })
  }, [commitProviderDrafts])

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
        const next = await desktopApi.providers.getLibrary()
        if (!isActive || revision !== refreshRevision.current) return
        // Sync the ref before marking the library loaded so immediate edits/flushes see the loaded snapshot.
        libraryRef.current = next
        setLibrary(next)
        isLibraryLoaded.current = true
        setIsLoaded(true)
        setLoadError(null)
      } catch {
        if (isActive && revision === refreshRevision.current) {
          setLoadError(
            'Could not load providers. Check that your keychain is unlocked and retry in Providers.'
          )
        }
      }
    })()
    return () => {
      isActive = false
    }
  }, [loadAttempt])

  const updateConfiguration = React.useCallback(
    (providerId: ModelProvider, configuration: ProviderEndpointDraft): void => {
      editLibrary((current) => applyConfigurationUpdate(current, providerId, configuration))
    },
    [editLibrary]
  )

  const addCustomProvider = React.useCallback(
    (provider: Omit<CustomProvider, 'id'>) =>
      mutateStructure(() => {
        const customProvider = { ...provider, id: crypto.randomUUID() }
        editLibrary((current) => applyAddCustomProvider(current, customProvider))
        return customProvider
      }),
    [mutateStructure, editLibrary]
  )

  const addModel = React.useCallback(
    (model: AddModelRequest) =>
      mutateStructure(() =>
        mutateModels(async () => {
          await desktopApi.providers.addModel(model)
        })
      ),
    [mutateStructure, mutateModels]
  )

  const removeModel = React.useCallback(
    (modelId: string) =>
      mutateStructure(async () => {
        editLibrary((current) => applyRemoveModel(current, modelId))
        await autosave.flush()
      }),
    [autosave, mutateStructure, editLibrary]
  )

  const updateModel = React.useCallback<ProviderLibraryActions['updateModel']>(
    (id, updates) =>
      mutateStructure(async () => {
        editLibrary((current) => applyUpdateModel(current, id, updates))
        await autosave.flush()
      }),
    [autosave, mutateStructure, editLibrary]
  )

  const syncModels = React.useCallback(
    (providerId: ModelProvider, models: DiscoveredModel[], isCurrent?: () => boolean) =>
      mutateStructure(async () => {
        // Recheck after older edits have drained, immediately before the destructive sync.
        if (isCurrent && !isCurrent()) return
        await mutateModels(() => desktopApi.providers.syncModels({ provider: providerId, models }))
      }),
    [mutateStructure, mutateModels]
  )

  const updateCustomProvider = React.useCallback(
    (providerId: ModelProvider, updates: Partial<Omit<CustomProvider, 'id'>>) => {
      editLibrary((current) => applyUpdateCustomProvider(current, providerId, updates))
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
        editLibrary((current) => applySetModelsEnabled(current, updates))
      }),
    [mutateStructure, editLibrary]
  )

  const removeCustomProvider = React.useCallback(
    (providerId: ModelProvider) =>
      mutateStructure(() => {
        // Selection cleanup is main's invariant: saveLibrary sanitizes a
        // selection this removal invalidated, and the saved snapshot refreshes
        // the local state.
        editLibrary((current) => applyRemoveCustomProvider(current, providerId))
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
