import { Badge, Button, Field, FieldLabel, Input, TabsContent } from '@mico/ui'
import type { ProviderConfiguration } from '@shared/data/schemas/provider'
import { XIcon } from 'lucide-react'
import type * as React from 'react'

import { SettingsNumberField } from '../settings-controls'
import { SettingsHelpTip } from '../settings-shell'
import { NumericStepperField, SamplingSliderRow } from './model-parameter-controls'
import { SAMPLING_PRESETS, type SamplingPreset, type SamplingPresetId } from './model-validation'

const CONTEXT_PRESETS = [
  ['8K', 8_192],
  ['32K', 32_768],
  ['128K', 131_072],
  ['200K', 200_000],
  ['256K', 262_144],
  ['400K', 400_000],
  ['1M', 1_000_000]
] as const

const OUTPUT_PRESETS = [
  ['4K', 4_096],
  ['8K', 8_192],
  ['16K', 16_384],
  ['32K', 32_768],
  ['64K', 65_536]
] as const

interface ModelParametersSectionProps {
  isEditing: boolean
  protocol: ProviderConfiguration['provider']
  saving: boolean
  modelId: string
  displayName: string
  context: string
  output: string
  temperature: string
  topP: string
  topK: string
  frequencyPenalty: string
  presencePenalty: string
  seed: string
  stopSequencesRaw: string
  parsedStopSequences: readonly string[]
  maxTemperature: number
  supportsTopK: boolean
  supportsPenalties: boolean
  windowTokens?: number
  outputTokens?: number
  inputTokens?: number
  reservedOutputTokens?: number
  inputBudgetPercent: number
  activePresetId: SamplingPresetId | null
  onModelIdChange: (value: string) => void
  onDisplayNameChange: (value: string) => void
  onApplyPreset: (preset: SamplingPreset) => void
  onContextChange: (value: string) => void
  onOutputChange: (value: string) => void
  onResetLimits: () => void
  onTemperatureChange: (value: string) => void
  onTopPChange: (value: string) => void
  onTopKChange: (value: string) => void
  onFrequencyPenaltyChange: (value: string) => void
  onPresencePenaltyChange: (value: string) => void
  onSeedChange: (value: string) => void
  onStopSequencesChange: (value: string) => void
  onRemoveStopSequence: (seq: string) => void
}

function ModelParametersSection({
  isEditing,
  protocol,
  saving,
  modelId,
  displayName,
  context,
  output,
  temperature,
  topP,
  topK,
  frequencyPenalty,
  presencePenalty,
  seed,
  stopSequencesRaw,
  parsedStopSequences,
  maxTemperature,
  supportsTopK,
  supportsPenalties,
  windowTokens,
  outputTokens,
  inputTokens,
  reservedOutputTokens,
  inputBudgetPercent,
  activePresetId,
  onModelIdChange,
  onDisplayNameChange,
  onApplyPreset,
  onContextChange,
  onOutputChange,
  onResetLimits,
  onTemperatureChange,
  onTopPChange,
  onTopKChange,
  onFrequencyPenaltyChange,
  onPresencePenaltyChange,
  onSeedChange,
  onStopSequencesChange,
  onRemoveStopSequence
}: ModelParametersSectionProps): React.JSX.Element {
  return (
    <TabsContent className="space-y-4" value="parameters">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="model-id">Model ID</FieldLabel>
          <Input
            className="font-mono"
            id="model-id"
            ink={false}
            onChange={(event) => onModelIdChange(event.target.value)}
            placeholder="e.g. gpt-4o"
            readOnly={isEditing}
            value={modelId}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="model-name">Display name</FieldLabel>
          <Input
            id="model-name"
            ink={false}
            name="displayName"
            onChange={(event) => onDisplayNameChange(event.target.value)}
            placeholder={modelId.trim() || 'Optional'}
            value={displayName}
          />
        </Field>
      </div>

      <div className="space-y-2 border-t border-border-hairline pt-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-secondary">Parameter presets</span>
        </div>
        <div aria-label="Parameter presets" className="flex flex-wrap gap-1.5" role="group">
          {SAMPLING_PRESETS.map((preset) => {
            const active = activePresetId === preset.id
            return (
              <Button
                aria-pressed={active}
                className="h-6.5 rounded-full px-2.5 text-xs"
                ink={false}
                key={preset.id}
                onClick={() => onApplyPreset(preset)}
                size="xs"
                type="button"
                variant={active ? 'secondary' : 'outline'}
              >
                {preset.label}
              </Button>
            )
          })}
        </div>
      </div>

      <div className="space-y-3 border-t border-border-hairline pt-3.5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="model-context">Context window</FieldLabel>
            <NumericStepperField
              disabled={saving}
              id="model-context"
              label="Context window"
              max={10_000_000}
              min={2}
              onChange={onContextChange}
              step={4_096}
              value={context}
            />
            <div
              aria-label="Context window presets"
              className="mt-1.5 flex flex-wrap gap-1"
              role="group"
            >
              {CONTEXT_PRESETS.map(([label, size]) => (
                <Button
                  aria-label={`Context window ${label}`}
                  aria-pressed={windowTokens === size}
                  className="h-6 rounded-full px-2 text-[11px] tabular-nums"
                  ink={false}
                  key={size}
                  onClick={() => onContextChange(String(size))}
                  size="xs"
                  title={`${size.toLocaleString('en-US')} tokens`}
                  type="button"
                  variant={windowTokens === size ? 'secondary' : 'outline'}
                >
                  {label}
                </Button>
              ))}
            </div>
          </Field>

          <Field>
            <FieldLabel htmlFor="model-output">Max output</FieldLabel>
            <NumericStepperField
              controlLabel="output tokens"
              disabled={saving}
              id="model-output"
              label="Max output"
              max={2_000_000}
              min={1}
              onChange={onOutputChange}
              step={1_024}
              value={output}
            />
            <div
              aria-label="Output token presets"
              className="mt-1.5 flex flex-wrap gap-1"
              role="group"
            >
              {OUTPUT_PRESETS.map(([label, size]) => (
                <Button
                  aria-label={`Output limit ${label}`}
                  aria-pressed={outputTokens === size}
                  className="h-6 rounded-full px-2 text-[11px] tabular-nums"
                  ink={false}
                  key={size}
                  onClick={() => onOutputChange(String(size))}
                  size="xs"
                  title={`${size.toLocaleString('en-US')} tokens`}
                  type="button"
                  variant={outputTokens === size ? 'secondary' : 'outline'}
                >
                  {label}
                </Button>
              ))}
            </div>
          </Field>
        </div>

        {inputTokens !== undefined || context.trim() ? (
          <div className="space-y-1.5 rounded-lg border border-border-hairline bg-surface-well px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                aria-live="polite"
                className="text-xs leading-relaxed text-text-secondary tabular-nums"
              >
                {inputTokens !== undefined && reservedOutputTokens !== undefined
                  ? `${inputTokens.toLocaleString('en-US')} input tokens, ${reservedOutputTokens.toLocaleString('en-US')} reserved for output`
                  : 'Enter a valid context window larger than the output limit.'}
              </p>
              {context || output ? (
                <Button
                  className="h-5 px-1.5 text-[11px]"
                  ink={false}
                  onClick={onResetLimits}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  Reset limits
                </Button>
              ) : null}
            </div>
            {inputTokens !== undefined ? (
              <div
                aria-hidden="true"
                className="h-1.5 w-full overflow-hidden rounded-full bg-surface-well-strong"
              >
                <div
                  className="h-full rounded-full bg-brand/75 transition-[width] duration-150 motion-reduce:transition-none"
                  style={{ width: `${inputBudgetPercent}%` }}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="space-y-3.5 border-t border-border-hairline pt-3.5">
        <SamplingSliderRow
          disabled={saving}
          id="model-temperature"
          label="Temperature"
          max={maxTemperature}
          min={0}
          onChange={onTemperatureChange}
          sliderDefault={Math.min(maxTemperature, 0.7)}
          sliderLabel="Sampling randomness"
          step={0.05}
          tooltip={
            protocol !== 'ollama'
              ? 'Controls randomness. Automatically omitted while thinking mode is active.'
              : 'Lower values give more deterministic answers.'
          }
          value={temperature}
        />

        <SamplingSliderRow
          disabled={saving}
          id="model-top-p"
          label="Top P"
          max={1}
          min={0}
          note={
            protocol === 'anthropic-compatible' && temperature.trim() !== '' && topP.trim() !== ''
              ? 'Anthropic rejects sending both Temperature and Top P together; Temperature takes precedence until cleared.'
              : undefined
          }
          onChange={onTopPChange}
          sliderDefault={0.95}
          sliderLabel="Nucleus sampling cutoff"
          step={0.05}
          tooltip="Nucleus sampling cutoff (0–1). Automatically omitted while thinking mode is active."
          value={topP}
        />

        {supportsTopK ? (
          <Field>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <FieldLabel htmlFor="model-top-k">Top K</FieldLabel>
                <SettingsHelpTip
                  content="Limits sampling to the top K most likely next tokens (1–500)."
                  label="About Top K"
                />
              </div>
              <SettingsNumberField
                aria-label="Top K"
                className="w-40"
                clearLabel="Reset Top K to Auto"
                coarseStep={10}
                disabled={saving}
                emptyStartValue={40}
                id="model-top-k"
                max={500}
                min={1}
                nullable
                onValueChange={onTopKChange}
                placeholder="Auto"
                step={1}
                value={topK}
              />
            </div>
          </Field>
        ) : null}

        {supportsPenalties ? (
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <SamplingSliderRow
              disabled={saving}
              id="model-frequency-penalty"
              label="Frequency penalty"
              max={2}
              min={-2}
              onChange={onFrequencyPenaltyChange}
              sliderDefault={0}
              sliderLabel="Token repetition range"
              step={0.1}
              tooltip="Penalizes tokens proportional to how often they appear so far (-2 to 2)."
              value={frequencyPenalty}
            />
            <SamplingSliderRow
              disabled={saving}
              id="model-presence-penalty"
              label="Presence penalty"
              max={2}
              min={-2}
              onChange={onPresencePenaltyChange}
              sliderDefault={0}
              sliderLabel="Topic novelty range"
              step={0.1}
              tooltip="Encourages introducing new topics by penalizing already-used tokens (-2 to 2)."
              value={presencePenalty}
            />
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 border-t border-border-hairline pt-3.5 sm:grid-cols-[11rem_minmax(0,1fr)]">
          <Field>
            <FieldLabel htmlFor="model-seed">Seed</FieldLabel>
            <SettingsNumberField
              aria-label="Seed"
              className="w-full"
              clearLabel="Reset Seed to Auto"
              coarseStep={100}
              disabled={saving}
              emptyStartValue={42}
              id="model-seed"
              max={2_147_483_647}
              min={-2_147_483_648}
              nullable
              onValueChange={onSeedChange}
              placeholder="Auto"
              step={1}
              value={seed}
            />
          </Field>

          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="model-stop-sequences">Stop sequences</FieldLabel>
              <span className="text-[11px] tabular-nums text-text-tertiary">
                {parsedStopSequences.length}/8
              </span>
            </div>
            <Input
              className="font-mono text-xs"
              id="model-stop-sequences"
              ink={false}
              onChange={(event) => onStopSequencesChange(event.target.value)}
              placeholder="Comma-separated, e.g. ###, END"
              value={stopSequencesRaw}
            />
            {parsedStopSequences.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {parsedStopSequences.slice(0, 8).map((seq) => (
                  <Badge
                    className="gap-1 font-mono text-[11px] font-normal"
                    ink={false}
                    key={seq}
                    size="sm"
                    variant="secondary"
                  >
                    <span className="max-w-32 truncate">{seq}</span>
                    <button
                      aria-label={`Remove stop sequence ${seq}`}
                      className="rounded-xs text-text-tertiary hover:text-text-primary"
                      onClick={() => onRemoveStopSequence(seq)}
                      type="button"
                    >
                      <XIcon aria-hidden="true" className="size-2.5" />
                    </button>
                  </Badge>
                ))}
              </div>
            ) : null}
          </Field>
        </div>
      </div>
    </TabsContent>
  )
}

export { ModelParametersSection }
