import {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit
} from '@mico/coding-agent/contracts'
import {
  Badge,
  Button,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Spinner,
  Toggle
} from '@mico/ui'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { ProviderIdSchema } from '@shared/data/schemas/provider'
import { LayersIcon, SlidersHorizontalIcon } from 'lucide-react'
import * as React from 'react'

import { BackgroundModel } from '../background-model'
import { ModelDialog } from '../providers/model-dialog'
import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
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
  const [budgetDraft, setBudgetDraft] = React.useState<string | null>(null)

  const currentBudgetText =
    budgetDraft ??
    (value?.applicationInputBudgetTokens !== null &&
    value?.applicationInputBudgetTokens !== undefined
      ? String(value.applicationInputBudgetTokens)
      : '')

  const parsedBudget = currentBudgetText.trim() === '' ? null : Number(currentBudgetText.trim())
  const budgetValid =
    parsedBudget === null ||
    (Number.isInteger(parsedBudget) && parsedBudget >= 4_096 && parsedBudget <= 2_000_000)
  const budgetDirty =
    value !== undefined &&
    budgetDraft !== null &&
    parsedBudget !== value.applicationInputBudgetTokens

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
              setBudgetDraft(null)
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
              <div className="flex items-center gap-2">
                <InputGroup aria-invalid={!budgetValid || undefined} className="w-40" ink={false}>
                  <InputGroupInput
                    aria-invalid={!budgetValid || undefined}
                    aria-label="Custom input budget cap in tokens"
                    className="text-right font-mono text-xs tabular-nums"
                    disabled={saving}
                    id="context-input-budget-cap"
                    inputMode="numeric"
                    max={2_000_000}
                    min={4_096}
                    onChange={(event) => setBudgetDraft(event.target.value)}
                    placeholder="Auto"
                    step={1024}
                    type="number"
                    value={currentBudgetText}
                  />
                  <InputGroupAddon
                    align="inline-end"
                    className="font-mono text-[11px] font-normal text-text-tertiary"
                  >
                    tok
                  </InputGroupAddon>
                </InputGroup>
                {budgetDirty ? (
                  <Button
                    disabled={saving || !budgetValid}
                    ink={true}
                    onClick={() => {
                      if (!budgetValid) return
                      void patch({ applicationInputBudgetTokens: parsedBudget }).then((ok) => {
                        if (ok) setBudgetDraft(null)
                      })
                    }}
                    size="xs"
                    type="button"
                  >
                    Save
                  </Button>
                ) : null}
              </div>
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
