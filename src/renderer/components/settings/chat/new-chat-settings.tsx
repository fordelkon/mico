import type { ModelReasoningCapabilities } from '@mico/coding-agent/contracts'
import { Button, RadioSelect, Spinner } from '@mico/ui'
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
import { BoxesIcon } from 'lucide-react'
import * as React from 'react'

import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert, SettingsSectionCard } from '../settings-shell'

function ThinkingDepthSetting(): React.JSX.Element {
  const { value: desktop, saving, error, patch } = usePreferences('desktop')
  const { commitProviderDrafts } = useProviderLibraryActions()
  const [capabilities, setCapabilities] = React.useState<ModelReasoningCapabilities | null>()
  const [modelError, setModelError] = React.useState<string>()
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    let active = true
    // The library selection updates optimistically. Query the committed model in main.
    void commitProviderDrafts()
      .then(() => (active ? window.api.chat.getCapabilities() : null))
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
  if (modelError)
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
  return (
    <>
      <SettingsRow
        help={
          unavailable
            ? 'This model uses its default depth. Your choice still applies to compatible models.'
            : depth === 'last' &&
                desktop?.lastThinkingEffort &&
                desktop.lastThinkingEffort !== 'default'
              ? `Last used depth (${thinkingEffortLabels[desktop.lastThinkingEffort]}) persists across restarts. Existing chats keep their own settings.`
              : 'Existing chats keep their own settings.'
        }
        title="Thinking depth"
      >
        {capabilities === undefined ? (
          <Spinner aria-label="Loading thinking options" />
        ) : capabilities ? (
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
        ) : (
          <span className="text-xs text-text-tertiary">Not supported</span>
        )}
      </SettingsRow>
      {error ? <SettingsCardAlert>{error}</SettingsCardAlert> : null}
    </>
  )
}

function NewChatSettings(): React.JSX.Element {
  const { library, isLoaded, loadError, saveError } = useProviderLibraryState()
  const { selectModel } = useProviderLibraryActions()
  const { selectedModelId } = library
  const [selectionError, setSelectionError] = React.useState<string>()
  const problem = loadError ?? saveError ?? selectionError
  return (
    <SettingsSectionCard
      contentClassName={settingsRowListClass}
      icon={<BoxesIcon />}
      padded={false}
      title="New chats"
    >
      <SettingsRow
        help={
          isLoaded && !getEligibleModels(library).length
            ? 'Enable a model in Providers to start chatting.'
            : 'Changing the model in an empty chat also updates this selection.'
        }
        title="Model"
      >
        <ChatModelSelector
          disabled={!isLoaded}
          library={library}
          onSelect={(id) => {
            setSelectionError(undefined)
            void selectModel(id).catch(() =>
              setSelectionError('Could not select this model. Check Providers and try again.')
            )
          }}
        />
      </SettingsRow>
      {problem ? (
        <SettingsCardAlert>{problem}</SettingsCardAlert>
      ) : selectedModelId ? (
        <ThinkingDepthSetting key={selectedModelId} />
      ) : null}
    </SettingsSectionCard>
  )
}

export { NewChatSettings }
