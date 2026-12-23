import {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit
} from '@mico/coding-agent/contracts'
import { Button, Spinner } from '@mico/ui'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { ProviderIdSchema } from '@shared/data/schemas/provider'
import { LayersIcon, SlidersHorizontalIcon } from 'lucide-react'
import * as React from 'react'

import { BackgroundModel } from '../background-model'
import { ModelDialog } from '../providers/model-dialog'
import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert, SettingsSectionCard } from '../settings-shell'
import { CompactionSetting } from './compaction-setting'

function ModelLimits(): React.JSX.Element | null {
  const { library, isLoaded } = useProviderLibraryState()
  const [trigger, setTrigger] = React.useState<HTMLButtonElement | null>(null)
  const model = library.models.find(({ id }) => id === library.selectedModelId)
  if (!isLoaded) return null
  if (!model)
    return (
      <p className="px-4 py-3 text-xs text-text-secondary">
        Select a model in New chats to adjust its context window.
      </p>
    )
  const custom = library.customProviders.find(({ id }) => id === model.providerId)
  const protocol = custom?.apiFormat ?? ProviderIdSchema.safeParse(model.providerId).data
  const { contextWindow, maxTokens, temperature } = model.parameters ?? {}
  const input = resolveModelInputLimit(contextWindow, maxTokens)
  const reserved = contextWindow && input ? contextWindow - input : maxTokens
  return (
    <>
      <SettingsRow
        title={model.name}
        help={
          <>
            <div className="tabular-nums text-text-secondary">
              {contextWindow
                ? `${contextWindow.toLocaleString('en-US')}-token window`
                : 'Window not set'}
              {' · '}
              {(input ?? DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS).toLocaleString('en-US')}{' '}
              {input ? 'input' : 'default input'}
              {' · '}
              {reserved
                ? `${reserved.toLocaleString('en-US')} ${input ? 'reserved for output' : 'max output'}`
                : 'Auto output'}
              {temperature !== undefined && ` · Temp ${temperature}`}
            </div>
            Limits apply to all chats using this model.
          </>
        }
      >
        <Button
          disabled={!protocol}
          ink={false}
          size="sm"
          variant="outline"
          onClick={(event) => setTrigger(event.currentTarget)}
        >
          <SlidersHorizontalIcon aria-hidden="true" />
          Edit limits
        </Button>
      </SettingsRow>
      {trigger && protocol && (
        <ModelDialog
          editor={{ model, trigger }}
          models={library.models}
          providerId={model.providerId}
          providerLabel={custom?.name ?? (protocol === 'ollama' ? 'Ollama' : protocol)}
          protocol={protocol}
          onClose={() => setTrigger(null)}
          onSaved={() => setTrigger(null)}
        />
      )}
    </>
  )
}

function ContextSettings(): React.JSX.Element {
  const { value, saving, error, update, reload } = usePreferences('desktop')
  const { library } = useProviderLibraryState()
  return (
    <SettingsSectionCard
      contentClassName={settingsRowListClass}
      icon={<LayersIcon />}
      padded={false}
      title="Context"
    >
      <ModelLimits key={library.selectedModelId} />
      {value ? (
        <>
          <CompactionSetting value={value} saving={saving} update={update} />
          <BackgroundModel
            key={value.compactionModel}
            title="Compaction model"
            help="Manual and automatic summaries send completed chat history, including tool results, to this model."
            value={value.compactionModel}
            disabled={saving}
            onChange={(compactionModel) => void update({ ...value, compactionModel })}
          />
        </>
      ) : !error ? (
        <div className="flex min-h-20 items-center justify-center">
          <Spinner aria-label="Loading compaction settings" />
        </div>
      ) : null}
      {error && (
        <SettingsCardAlert
          action={
            !value && (
              <Button ink={false} onClick={reload} size="sm" variant="outline">
                Retry
              </Button>
            )
          }
        >
          {error}
        </SettingsCardAlert>
      )}
    </SettingsSectionCard>
  )
}

export { ContextSettings }
