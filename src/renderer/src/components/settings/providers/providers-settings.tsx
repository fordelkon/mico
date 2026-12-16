import { useListReorderAnimation } from '@renderer/hooks/use-list-reorder-animation'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import { Bot } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsPageShell } from '../settings-shell'
import { useProviderLibraryActions, useProviderLibraryState } from './provider-library'
import { ProvidersSection } from './providers-section'
import { builtInProviderIds, type ProviderId, ProvidersSidebar } from './providers-sidebar'

function ProvidersSettings(): React.JSX.Element {
  const initialProviderId = builtInProviderIds[0] ?? 'ollama'
  const [activeProviderId, setActiveProviderId] = React.useState<ProviderId>(initialProviderId)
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
    (customProviderIds: ProviderId[]) =>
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

  const selectProviderPage = (providerId: ProviderId): void => {
    setActiveProviderId(providerId)
    void selectProvider(providerId)
  }

  return (
    <SettingsPageShell
      icon={<Bot />}
      title="Providers"
      description="Configure built-in and custom model endpoints."
      layout="split"
    >
      {loadError ? (
        <div className="shrink-0 px-6 pt-4">
          <SettingsAlert variant="destructive">{loadError}</SettingsAlert>
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden p-3">
        <div className="flex size-full min-h-0 gap-3">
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
      </div>
    </SettingsPageShell>
  )
}

export { ProvidersSettings }
