import { DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS, resolveModelInputLimit } from '@mico/protocol'
import { Button, Toggle } from '@mico/ui'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { ProviderIdSchema } from '@shared/data/schemas/provider'
import { SlidersHorizontalIcon } from 'lucide-react'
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
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { CompactionSetting } from './compaction-setting'

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

function ModelLimits(): React.JSX.Element | null {
  const { library, isLoaded } = useProviderLibraryState()
  const [trigger, setTrigger] = React.useState<HTMLButtonElement | null>(null)
  const model = library.models.find(({ id }) => id === library.selectedModelId)
  if (!isLoaded || !model) return null

  const custom = library.customProviders.find(({ id }) => id === model.providerId)
  const protocol = custom?.apiFormat ?? ProviderIdSchema.safeParse(model.providerId).data
  const { contextWindow, maxTokens, temperature } = model.parameters ?? {}
  const input = resolveModelInputLimit(contextWindow, maxTokens)
  const reserved = contextWindow && input ? contextWindow - input : maxTokens
  const metrics: string[] = [
    contextWindow ? `${compactTokens.format(contextWindow)} window` : 'Window not set',
    `${compactTokens.format(input ?? DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS)} ${input ? 'input' : 'default input'}`,
    reserved ? `${compactTokens.format(reserved)} output` : 'Auto output'
  ]
  if (temperature !== undefined) {
    metrics.push(`Temperature ${temperature}`)
  }

  return (
    <>
      <SettingsRow
        help={
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-text-secondary tabular-nums">
            {metrics.map((metric) => (
              <span key={metric}>{metric}</span>
            ))}
          </div>
        }
        title={model.name}
        tooltip="Applies to all chats using this model."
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
            help="Summarizes completed chat history, including tool results."
            value={value.compactionModel}
            disabled={saving}
            onChange={(compactionModel) => void patch({ compactionModel })}
          />
          <SettingsAdvancedDisclosure
            revealFor={['chat-cache-retention', 'chat-input-budget']}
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
              help="Reuses stable prompt prefixes across turns to reduce latency and input cost."
              searchHit="chat-cache-retention"
              title="Prompt cache retention"
              tooltip="Short keeps cache for 5 minutes; Long keeps cache for 1 hour on Anthropic and 24 hours on OpenAI Responses."
            >
              <SettingsSegmentedControl
                aria-label="Prompt cache retention"
                disabled={saving}
                value={value.cacheRetention}
                onValueChange={(cacheRetention) => void patch({ cacheRetention })}
                options={[
                  { value: 'short', label: 'Short' },
                  { value: 'long', label: 'Long' },
                  { value: 'none', label: 'Off' }
                ]}
              />
            </SettingsRow>

            <SettingsRow
              help="Optional ceiling below the model window. Leave blank for automatic limits."
              htmlFor="context-input-budget-cap"
              searchHit="chat-input-budget"
              title="Input token limit"
              tooltip="Accepts 4,096 to 2,000,000 tokens."
            >
              <SettingsNumberInput
                aria-label="Input token limit in tokens"
                className="w-48"
                clearLabel="Reset input token limit to Auto"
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
              help="Reminds the assistant near step or context limits so it can wrap up cleanly."
              htmlFor="context-runtime-meter"
              title="Limit reminders"
            >
              <Toggle
                aria-label="Limit reminders"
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
        <SettingsRowsSkeleton label="Loading compaction settings" rows={2} />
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
