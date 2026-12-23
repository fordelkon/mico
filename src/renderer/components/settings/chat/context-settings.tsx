import {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit
} from '@mico/coding-agent/contracts'
import { Badge, Button, Spinner, Toggle } from '@mico/ui'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { ProviderIdSchema } from '@shared/data/schemas/provider'
import { LayersIcon, SlidersHorizontalIcon } from 'lucide-react'
import * as React from 'react'

import { BackgroundModel } from '../background-model'
import { ModelDialog } from '../providers/model-dialog'
import {
  SettingsNumberInput,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsCardAlert,
  SettingsSectionCard
} from '../settings-shell'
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
  const { value, saving, error, patch, update, reload } = usePreferences('desktop')
  const { library } = useProviderLibraryState()

  const advancedCustomizedCount = value
    ? (value.cacheRetention !== 'short' ? 1 : 0) +
      (value.applicationInputBudgetTokens !== null ? 1 : 0) +
      (!value.runtimeMeter ? 1 : 0)
    : 0

  return (
    <SettingsSectionCard
      contentClassName={settingsRowListClass}
      icon={<LayersIcon />}
      padded={false}
      title="Context & compaction"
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
            onChange={(compactionModel) => void patch({ compactionModel })}
          />
          <SettingsAdvancedDisclosure
            title="Advanced context & caching"
            customizedCount={advancedCustomizedCount}
            resetDisabled={saving}
            onReset={() => {
              void patch({
                cacheRetention: 'short',
                applicationInputBudgetTokens: null,
                runtimeMeter: true
              })
            }}
          >
            <SettingsRow
              title="Prompt cache retention"
              help="Reuse stable prompt prefixes across turns. Anthropic Long uses 1h TTL; OpenAI Responses uses 24h; unsupported proxies fall back cleanly."
            >
              <SettingsSegmentedControl
                aria-label="Prompt cache retention"
                disabled={saving}
                value={value.cacheRetention}
                onValueChange={(cacheRetention) => void patch({ cacheRetention })}
                options={[
                  { value: 'short', label: 'Short (5m)' },
                  { value: 'long', label: 'Long (1h)' },
                  { value: 'none', label: 'Off' }
                ]}
              />
            </SettingsRow>

            <SettingsRow
              badge={
                value.applicationInputBudgetTokens === null ? (
                  <Badge ink={false} size="sm" variant="secondary">
                    Auto
                  </Badge>
                ) : undefined
              }
              help="Optional ceiling (4,096–2,000,000 tokens) to narrow the application input budget below the model window. Leave blank for automatic model limits."
              htmlFor="context-input-budget-cap"
              title="Custom input budget cap"
            >
              <SettingsNumberInput
                aria-label="Custom input budget cap in tokens"
                className="w-48"
                clearLabel="Reset input budget cap to Auto"
                coarseStep={32_768}
                emptyStartValue={DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS}
                id="context-input-budget-cap"
                max={2_000_000}
                min={4_096}
                nullable
                onCommit={(applicationInputBudgetTokens) => patch({ applicationInputBudgetTokens })}
                placeholder="Auto"
                step={4_096}
                unit="tok"
                value={value.applicationInputBudgetTokens}
              />
            </SettingsRow>

            <SettingsRow
              help="Inject a lightweight transient runtime meter near step or budget ceilings so the agent knows when to wrap up or fold context."
              htmlFor="context-runtime-meter"
              title="Runtime meter"
            >
              <Toggle
                aria-label="Runtime meter"
                checked={value.runtimeMeter}
                disabled={saving}
                id="context-runtime-meter"
                ink={false}
                onCheckedChange={(runtimeMeter) => void patch({ runtimeMeter })}
              />
            </SettingsRow>
          </SettingsAdvancedDisclosure>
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
