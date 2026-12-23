import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import { useListReorderAnimation } from '@renderer/hooks/use-list-reorder-animation'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { ModelProvider } from '@shared/data/schemas/provider'
import { Bot } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsPageShell } from '../settings-shell'
import { ProvidersSection } from './providers-section'
import { builtInProviderIds, ProvidersSidebar } from './providers-sidebar'

function ProvidersSettings(): React.JSX.Element {
  const initialProviderId = builtInProviderIds[0] ?? 'ollama'
  const [activeProviderId, setActiveProviderId] = React.useState<ModelProvider>(initialProviderId)
  const hasSelectedDefaultProvider = React.useRef(false)
  const { selectProvider } = useProviderLibraryActions()
  const { isLoaded, library, loadError } = useProviderLibraryState()
  const providerOrderKey = sortByEnabledOrder(
    [...builtInProviderIds, ...library.customProviders.map(({ id }) => id)],
    library.enabledProviderIds,
    (providerId) => providerId
  )
    .map((id) => `${id}:${library.enabledProviderIds.includes(id) ? '1' : '0'}`)
    .join('\0')
  const providerReorderAnimation = useListReorderAnimation(providerOrderKey)
  const getFirstProviderId = React.useCallback(
    (customProviderIds: ModelProvider[]) =>
      sortByEnabledOrder(
        [...builtInProviderIds, ...customProviderIds],
        library.enabledProviderIds,
        (providerId) => providerId
      )[0] ?? initialProviderId,
    [initialProviderId, library.enabledProviderIds]
  )

  React.useEffect(() => {
    if (!isLoaded || hasSelectedDefaultProvider.current) return

    const providerIds = [...builtInProviderIds, ...library.customProviders.map(({ id }) => id)]
    const fallbackProviderId = getFirstProviderId(library.customProviders.map(({ id }) => id))
    const restoredProviderId =
      library.selectedProviderId && providerIds.includes(library.selectedProviderId)
        ? library.selectedProviderId
        : fallbackProviderId

    setActiveProviderId(restoredProviderId)
    if (library.selectedProviderId && library.selectedProviderId !== restoredProviderId)
      void selectProvider(restoredProviderId)
    hasSelectedDefaultProvider.current = true
  }, [
    getFirstProviderId,
    isLoaded,
    library.customProviders,
    library.selectedProviderId,
    selectProvider
  ])

  const selectProviderPage = (providerId: ModelProvider): void => {
    setActiveProviderId(providerId)
    void selectProvider(providerId)
  }

  return (
    <SettingsPageShell
      description="Configure model providers, API credentials, and per-model parameters."
      icon={<Bot />}
      title="Providers"
      layout="split"
    >
      {loadError ? (
        <div className="shrink-0 border-b border-border-hairline px-6 py-3 sm:px-8">
          <SettingsAlert variant="destructive">{loadError}</SettingsAlert>
        </div>
      ) : null}
      <div className="@container/providers flex min-h-0 flex-1 overflow-hidden">
        <ProvidersSidebar
          activeProviderId={activeProviderId}
          customProviders={library.customProviders}
          enabledProviderIds={library.enabledProviderIds}
          itemRef={providerReorderAnimation.itemRef}
          onCustomProviderAdded={selectProviderPage}
          onSelect={selectProviderPage}
        />
        <ProvidersSection
          key={activeProviderId}
          onCustomProviderRemoved={(providerId) => {
            const fallbackProviderId = getFirstProviderId(
              library.customProviders.filter(({ id }) => id !== providerId).map(({ id }) => id)
            )
            selectProviderPage(fallbackProviderId)
          }}
          onProviderReorder={providerReorderAnimation.capture}
          providerId={activeProviderId}
        />
      </div>
    </SettingsPageShell>
  )
}

export { ProvidersSettings }
