import * as React from 'react'

import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'

import { getEligibleModels } from './chat-model-selector'

type UseComposerModelSelectionOptions = {
  draftKey: string
  onModelSelected: () => Promise<void>
  selectedModelEntryId?: string | null
  selectSessionModel?: (modelEntryId: string) => Promise<void>
}

type ComposerModelSelection = {
  isSelecting: boolean
  hasSelectedModel: boolean
  currentModelId: string | null | undefined
  library: ReturnType<typeof useProviderLibraryState>['library']
  selectModel: (modelId: string) => Promise<void>
  selectionError: string | null
}

function useComposerModelSelection({
  draftKey,
  onModelSelected,
  selectedModelEntryId,
  selectSessionModel
}: UseComposerModelSelectionOptions): ComposerModelSelection {
  const { library, loadError } = useProviderLibraryState()
  const { selectModel: selectLibraryModel } = useProviderLibraryActions()
  const [selection, setSelection] = React.useState<{
    draftKey: string
    pending: boolean
    error?: string
  }>()
  const current = selection?.draftKey === draftKey ? selection : undefined

  const selectModel = React.useCallback(
    async (modelId: string): Promise<void> => {
      const pending = { draftKey, pending: true }
      setSelection(pending)
      let selected = false
      try {
        if (selectSessionModel) await selectSessionModel(modelId)
        else await selectLibraryModel(modelId)
        selected = true
        await onModelSelected()
        setSelection((latest) => (latest === pending ? undefined : latest))
      } catch {
        const error = selected
          ? 'Model selected. Could not refresh thinking options. Select the model again to retry.'
          : 'Could not select this model. Verify its provider settings and try again.'
        setSelection((latest) =>
          latest === pending ? { draftKey, pending: false, error } : latest
        )
      }
    },
    [draftKey, onModelSelected, selectLibraryModel, selectSessionModel]
  )
  const eligibleModels = React.useMemo(() => getEligibleModels(library), [library])
  const currentModelId = selectedModelEntryId ?? library?.selectedModelId
  const hasSelectedModel = React.useMemo(
    () => eligibleModels.some(({ id }) => id === currentModelId),
    [currentModelId, eligibleModels]
  )

  return {
    isSelecting: current?.pending ?? false,
    currentModelId,
    hasSelectedModel,
    library,
    selectModel,
    selectionError:
      loadError ??
      current?.error ??
      (selectedModelEntryId && library && !hasSelectedModel
        ? 'The model for this conversation is unavailable. Select an enabled model to continue.'
        : null)
  }
}

export { useComposerModelSelection }
