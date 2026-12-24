import { Card, Skeleton } from '@mico/ui'
import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import { useListReorderAnimation } from '@renderer/hooks/use-list-reorder-animation'
import { sortByEnabledOrder } from '@renderer/utils/enabled-order'
import type { ModelProvider } from '@shared/data/schemas/provider'
import * as React from 'react'

import { SettingsAlert, SettingsPageShell, SettingsRowsSkeleton } from '../settings-shell'
import { ProvidersSection } from './providers-section'
import { builtInProviderIds, ProvidersSidebar } from './providers-sidebar'

function ProvidersSplitSkeleton(): React.JSX.Element {
  return (
    <div className="@container/providers flex min-h-0 flex-1 overflow-hidden" role="status">
      <span className="sr-only">Loading providers</span>
      <aside
        aria-hidden="true"
        className="providers-sidebar flex h-full shrink-0 flex-col overflow-hidden border-r border-border-hairline bg-surface-well"
      >
        <div className="flex h-13 shrink-0 items-center border-b border-border-hairline px-2.5">
          <Skeleton className="h-8 w-full rounded-lg" />
        </div>
        <div className="flex flex-1 flex-col gap-1.5 px-2.5 py-3">
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
        <div className="shrink-0 border-t border-border-hairline px-2.5 py-2.5">
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
      </aside>
      <div aria-hidden="true" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-6 py-5 sm:px-8">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Skeleton className="size-6 rounded-md" />
              <Skeleton className="h-6 w-32 rounded-md" />
            </div>
            <div className="flex items-center gap-2.5">
              <Skeleton className="h-8 w-16 rounded-lg" />
              <Skeleton className="h-6 w-10 rounded-full" />
            </div>
          </div>
          <div className="mt-5 space-y-6">
            <Card
              className="gap-0 rounded-xl py-0"
              ink={false}
              radius={12}
              shadow="hair"
              stock="card"
            >
              <div className="space-y-4 p-4">
                <div className="space-y-2">
                  <Skeleton className="h-3.5 w-20 rounded-sm" />
                  <Skeleton className="h-9 w-full rounded-lg" />
                </div>
                <div className="space-y-2">
                  <Skeleton className="h-3.5 w-28 rounded-sm" />
                  <Skeleton className="h-9 w-full rounded-lg" />
                </div>
              </div>
            </Card>
            <div className="space-y-3">
              <Skeleton className="h-4 w-16 rounded-sm" />
              <Card
                className="gap-0 rounded-xl py-0"
                ink={false}
                radius={12}
                shadow="hair"
                stock="card"
              >
                <div className="overflow-hidden rounded-xl">
                  <SettingsRowsSkeleton label={false} rows={3} />
                </div>
              </Card>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function ProvidersSettings(): React.JSX.Element {
  const initialProviderId = builtInProviderIds[0] ?? 'ollama'
  const [activeProviderId, setActiveProviderId] = React.useState<ModelProvider | null>(null)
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

  const providerIds = React.useMemo(
    () => [...builtInProviderIds, ...library.customProviders.map(({ id }) => id)],
    [library.customProviders]
  )
  const fallbackProviderId = getFirstProviderId(library.customProviders.map(({ id }) => id))
  const restoredProviderId =
    library.selectedProviderId && providerIds.includes(library.selectedProviderId)
      ? library.selectedProviderId
      : fallbackProviderId
  const resolvedProviderId = activeProviderId ?? restoredProviderId

  React.useEffect(() => {
    if (!isLoaded || hasSelectedDefaultProvider.current) return

    setActiveProviderId(restoredProviderId)
    if (library.selectedProviderId && library.selectedProviderId !== restoredProviderId)
      void selectProvider(restoredProviderId)
    hasSelectedDefaultProvider.current = true
  }, [isLoaded, library.selectedProviderId, restoredProviderId, selectProvider])

  const selectProviderPage = (providerId: ModelProvider): void => {
    setActiveProviderId(providerId)
    void selectProvider(providerId)
  }

  return (
    <SettingsPageShell title="Providers" layout="split">
      {loadError ? (
        <div className="shrink-0 border-b border-border-hairline px-6 py-3 sm:px-8">
          <SettingsAlert variant="destructive">{loadError}</SettingsAlert>
        </div>
      ) : null}
      {!isLoaded && !loadError ? (
        <ProvidersSplitSkeleton />
      ) : (
        <div className="@container/providers flex min-h-0 flex-1 overflow-hidden">
          <ProvidersSidebar
            activeProviderId={resolvedProviderId}
            customProviders={library.customProviders}
            enabledProviderIds={library.enabledProviderIds}
            itemRef={providerReorderAnimation.itemRef}
            onCustomProviderAdded={selectProviderPage}
            onSelect={selectProviderPage}
          />
          <ProvidersSection
            key={resolvedProviderId}
            onCustomProviderRemoved={(providerId) => {
              const nextFallbackProviderId = getFirstProviderId(
                library.customProviders.filter(({ id }) => id !== providerId).map(({ id }) => id)
              )
              selectProviderPage(nextFallbackProviderId)
            }}
            onProviderReorder={providerReorderAnimation.capture}
            providerId={resolvedProviderId}
          />
        </div>
      )}
    </SettingsPageShell>
  )
}

export { ProvidersSettings }
