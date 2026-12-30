import type { ModelReasoningCapabilities } from '@mico/protocol'
import { Button, RadioSelect, Skeleton } from '@mico/ui'
import { desktopApi } from '@renderer/api'
import {
  ChatModelSelector,
  getEligibleModels
} from '@renderer/components/chat/composer/chat-model-selector'
import { thinkingEffortLabels } from '@renderer/components/chat/composer/thinking-selector'
import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { useSandboxBackend } from '@renderer/hooks/use-sandbox-backend'
import * as React from 'react'

import { NewChatAccess } from '../new-chat-access'
import { settingsRowListClass } from '../settings-controls'
import { useSettingsNavigation } from '../settings-navigation'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert, SettingsRowsSkeleton, SettingsSectionCard } from '../settings-shell'

function ThinkingDepthSetting(): React.JSX.Element | null {
  const { value: desktop, saving, error, patch } = usePreferences('desktop')
  const { commitProviderDrafts } = useProviderLibraryActions()
  const [capabilities, setCapabilities] = React.useState<ModelReasoningCapabilities | null>()
  const [modelError, setModelError] = React.useState<string>()
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    let active = true
    // The library selection updates optimistically. Query the committed model in main.
    void commitProviderDrafts()
      .then(() => (active ? desktopApi.chat.getCapabilities() : null))
      .then(
        (next) => {
          if (active) setCapabilities(next)
        },
        () => {
          if (active)
            setModelError('Could not load thinking options. Check the provider and try again.')
        }
      )
    return () => {
      active = false
    }
  }, [commitProviderDrafts, attempt])

  const depth = desktop?.defaultThinkingDepth ?? 'last'
  const unavailable =
    capabilities &&
    depth !== 'last' &&
    depth !== 'default' &&
    !capabilities.selectableEfforts.includes(depth)

  if (modelError) {
    return (
      <SettingsCardAlert
        action={
          <Button
            ink={false}
            onClick={() => {
              setModelError(undefined)
              setAttempt((value) => value + 1)
            }}
            size="xs"
            variant="outline"
          >
            Retry
          </Button>
        }
      >
        {modelError}
      </SettingsCardAlert>
    )
  }

  if (capabilities === null) return null

  const help = unavailable
    ? 'This model uses its default depth. Your choice still applies to compatible models.'
    : depth === 'last' && desktop?.lastThinkingEffort && desktop.lastThinkingEffort !== 'default'
      ? `Last used depth (${thinkingEffortLabels[desktop.lastThinkingEffort]}) persists across restarts.`
      : 'Applies to new chats. Existing chats keep their own setting.'

  return (
    <>
      <SettingsRow help={help} title="Thinking depth">
        {capabilities === undefined ? (
          <div role="status">
            <span className="sr-only">Loading thinking options</span>
            <Skeleton aria-hidden="true" className="h-9 w-36 rounded-lg" />
          </div>
        ) : (
          <RadioSelect
            align="end"
            aria-label="Thinking depth"
            disabled={saving || !desktop}
            ink={false}
            onValueChange={(defaultThinkingDepth) => void patch({ defaultThinkingDepth })}
            options={[
              { value: 'last', label: 'Last used' },
              { value: 'default', label: 'Model default' },
              ...capabilities.selectableEfforts
                .filter((value) => value !== 'default')
                .map((value) => ({
                  value,
                  label: thinkingEffortLabels[value]
                }))
            ]}
            value={unavailable ? 'default' : depth}
          />
        )}
      </SettingsRow>
      {error ? <SettingsCardAlert>{error}</SettingsCardAlert> : null}
    </>
  )
}

function NewChatSettings(): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const agents = usePreferences('agents')
  const detected = useSandboxBackend()
  const { library, isLoaded, loadError, saveError } = useProviderLibraryState()
  const { selectModel } = useProviderLibraryActions()
  const { selectedModelId } = library
  const [selectionError, setSelectionError] = React.useState<string>()
  const problem = loadError ?? saveError ?? selectionError
  const hasEligibleModels = getEligibleModels(library).length > 0

  return (
    <SettingsSectionCard
      action={
        navigate ? (
          <Button
            ink={false}
            onClick={() => navigate('permissions')}
            size="xs"
            type="button"
            variant="ghost"
          >
            Manage permissions
          </Button>
        ) : undefined
      }
      anchorId="settings-chat-new"
      contentClassName={settingsRowListClass}
      description="Existing chats keep their own approval and access settings."
      padded={false}
      title="New chats"
    >
      <SettingsRow
        help={
          isLoaded && !hasEligibleModels
            ? navigate
              ? 'Enable a model to start chatting.'
              : 'Enable a model in Providers to start chatting.'
            : 'Changing the model in an empty chat also updates this selection.'
        }
        title="Model"
      >
        {isLoaded && !hasEligibleModels && navigate ? (
          <Button
            ink={false}
            onClick={() => navigate('providers')}
            size="sm"
            type="button"
            variant="outline"
          >
            Configure in Providers
          </Button>
        ) : (
          <ChatModelSelector
            disabled={!isLoaded}
            library={library}
            triggerVariant="outline"
            onSelect={(id) => {
              setSelectionError(undefined)
              void selectModel(id).catch(() =>
                setSelectionError('Could not select this model. Check Providers and try again.')
              )
            }}
          />
        )}
      </SettingsRow>
      {problem ? (
        <SettingsCardAlert>{problem}</SettingsCardAlert>
      ) : selectedModelId ? (
        <ThinkingDepthSetting key={selectedModelId} />
      ) : null}
      {agents.value ? (
        <NewChatAccess
          settings={agents.value}
          detected={detected}
          saving={agents.saving}
          patch={agents.patch}
        />
      ) : !agents.error ? (
        <SettingsRowsSkeleton label="Loading chat defaults" rows={2} />
      ) : null}
    </SettingsSectionCard>
  )
}

export { NewChatSettings }
