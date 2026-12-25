import { resolveModelInputLimit } from '@mico/coding-agent/contracts'
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  Toggle
} from '@mico/ui'
import {
  type CatalogModel,
  useProviderLibraryActions
} from '@renderer/components/providers/provider-library'
import {
  type ModelCapabilities,
  ModelCapabilitiesSchema,
  ModelCustomHeadersSchema,
  ModelExtraBodySchema,
  type ModelParameters,
  ModelParametersSchema,
  type ModelPricing,
  ModelPricingSchema,
  type ProviderConfiguration,
  snapReasoningEffort,
  THINKING_EFFORTS,
  type ThinkingEffort
} from '@shared/data/schemas/provider'
import type { AddModelRequest } from '@shared/ipc/schemas/providers'
import {
  ArrowRightIcon,
  BrainIcon,
  EyeIcon,
  MinusIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  WrenchIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'
import * as z from 'zod'

import { cleanIpcMessage } from '../ipc-error'
import { SettingsNumberField, SettingsRangeSlider } from '../settings-controls'
import { SettingsAlert, SettingsHelpTip } from '../settings-shell'
import '../settings-controls.css'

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

const THINKING_BUDGET_PRESETS = [
  ['4K', 4_096],
  ['16K', 16_384],
  ['32K', 32_768],
  ['64K', 65_536]
] as const

const REASONING_LEVEL_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh'
} satisfies Record<ThinkingEffort, string>

type SamplingPresetId = 'default' | 'precise' | 'balanced' | 'creative'

const SAMPLING_PRESETS: ReadonlyArray<{
  id: SamplingPresetId
  label: string
  temperature?: number
  topP?: number
}> = [
  { id: 'default', label: 'Default' },
  { id: 'precise', label: 'Precise / Coding', temperature: 0.2, topP: 0.9 },
  { id: 'balanced', label: 'Balanced', temperature: 0.7, topP: 0.95 },
  { id: 'creative', label: 'Creative', temperature: 1, topP: 0.98 }
]

type DialogTab = 'parameters' | 'capabilities' | 'advanced'

type ModelEditor = {
  model?: CatalogModel
  trigger?: HTMLButtonElement
}

function parseOptionalNumber(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : Number.NaN
}

function parseStopSequences(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const token of raw.split(/[\n,]+/)) {
    const cleaned = token.trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
  }
  return result
}

const PlainJsonObjectSchema = z.record(z.string(), z.json())

function parseJsonSchemaField<T>(
  raw: string,
  label: string,
  schema: z.ZodType<T>
): { ok: true; value: T | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '{}') return { ok: true, value: undefined }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: `${label} must be valid JSON.` }
  }
  const objectCheck = PlainJsonObjectSchema.safeParse(parsed)
  if (!objectCheck.success) {
    return { ok: false, error: `${label} must be a JSON object.` }
  }
  if (Object.keys(objectCheck.data).length === 0) return { ok: true, value: undefined }
  const checked = schema.safeParse(objectCheck.data)
  if (!checked.success) {
    return {
      ok: false,
      error: checked.error.issues[0]?.message ?? `${label} is invalid.`
    }
  }
  return { ok: true, value: checked.data }
}

function sameLevelSelection(
  left: readonly ThinkingEffort[],
  right: readonly ThinkingEffort[]
): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/**
 * Stepper input styled identically to SettingsNumberField while preserving a native
 * `type="number"` input for existing numeric limit forms and accessibility expectations.
 */
function NumericStepperField({
  id,
  label,
  controlLabel,
  value,
  min,
  max,
  step,
  placeholder = 'Auto',
  unit = 'tok',
  disabled,
  onChange
}: {
  id: string
  label: string
  controlLabel?: string
  value: string
  min: number
  max: number
  step: number
  placeholder?: string
  unit?: string
  disabled?: boolean
  onChange: (next: string) => void
}): React.JSX.Element {
  const actionNoun = controlLabel ?? label
  const trimmed = value.trim()
  const numeric = trimmed ? Number(trimmed) : undefined
  const validInt = numeric !== undefined && Number.isFinite(numeric) ? Math.trunc(numeric) : null
  const decDisabled = disabled || validInt === null || validInt <= min
  const incDisabled = disabled || (validInt !== null && validInt >= max)

  const adjust = (delta: number): void => {
    const base = validInt ?? (delta > 0 ? Math.max(min, step) - step : min)
    const next = Math.min(max, Math.max(min, base + delta))
    onChange(String(next))
  }

  return (
    <div
      className="settings-number w-full"
      data-disabled={disabled ? 'true' : undefined}
      data-slot="settings-number"
    >
      <button
        aria-label={`Decrease ${actionNoun}`}
        className="settings-number__step settings-number__step--dec"
        disabled={decDisabled}
        onClick={() => adjust(-step)}
        tabIndex={-1}
        type="button"
      >
        <MinusIcon aria-hidden="true" strokeWidth={2} />
      </button>
      <div className="settings-number__field">
        {trimmed && !disabled ? (
          <button
            aria-label={`Clear ${actionNoun}`}
            className="settings-number__clear"
            onClick={() => onChange('')}
            title={`Reset ${label} to Auto`}
            type="button"
          >
            <XIcon aria-hidden="true" strokeWidth={2} />
          </button>
        ) : null}
        <input
          className="settings-number__input settings-number-bare"
          disabled={disabled}
          id={id}
          min={min}
          max={max}
          placeholder={placeholder}
          type="number"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        {unit && trimmed ? <span className="settings-number__unit">{unit}</span> : null}
      </div>
      <button
        aria-label={`Increase ${actionNoun}`}
        className="settings-number__step settings-number__step--inc"
        disabled={incDisabled}
        onClick={() => adjust(step)}
        tabIndex={-1}
        type="button"
      >
        <PlusIcon aria-hidden="true" strokeWidth={2} />
      </button>
    </div>
  )
}

function SamplingSliderRow({
  id,
  label,
  sliderLabel,
  tooltip,
  value,
  min,
  max,
  step,
  sliderDefault,
  disabled,
  onChange,
  note
}: {
  id: string
  label: string
  sliderLabel: string
  tooltip?: string
  value: string
  min: number
  max: number
  step: number
  sliderDefault: number
  disabled?: boolean
  onChange: (next: string) => void
  note?: string
}): React.JSX.Element {
  const parsed = parseOptionalNumber(value)
  const hasValue = value.trim() !== ''
  const clampedSlider =
    parsed !== undefined && Number.isFinite(parsed)
      ? Math.min(max, Math.max(min, parsed))
      : sliderDefault

  return (
    <Field>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
          {tooltip ? <SettingsHelpTip content={tooltip} label="More information" /> : null}
        </div>
        {hasValue ? (
          <Button
            className="h-5 px-1.5 text-[11px] text-text-tertiary hover:text-text-primary"
            disabled={disabled}
            ink={false}
            onClick={() => onChange('')}
            size="xs"
            title={`Reset ${label} to Auto`}
            type="button"
            variant="ghost"
          >
            Auto
          </Button>
        ) : (
          <span className="text-[11px] text-text-tertiary">Auto</span>
        )}
      </div>
      <div className="flex items-center gap-3">
        <SettingsRangeSlider
          aria-label={sliderLabel}
          aria-valuetext={hasValue ? value : 'Auto'}
          className="min-w-0 flex-1 [&_input]:w-full"
          disabled={disabled}
          max={max}
          min={min}
          onValueChange={(next) => {
            const rounded = Math.round(next * 100) / 100
            onChange(String(rounded))
          }}
          step={step}
          value={clampedSlider}
          valueLabel={
            <Input
              className="settings-number-bare h-7 w-18 px-2 text-right font-mono text-xs tabular-nums"
              disabled={disabled}
              id={id}
              ink={false}
              max={max}
              min={min}
              placeholder="Auto"
              step="any"
              type="number"
              value={value}
              onChange={(event) => onChange(event.target.value)}
            />
          }
        />
      </div>
      {note ? <p className="text-[11px] leading-relaxed text-warning">{note}</p> : null}
    </Field>
  )
}

function ModelDialog({
  editor: { model, trigger },
  models,
  providerId,
  providerLabel,
  protocol,
  onClose,
  onSaved
}: {
  editor: ModelEditor
  models: CatalogModel[]
  providerId: string
  providerLabel: string
  protocol: ProviderConfiguration['provider']
  onClose: () => void
  onSaved: () => void
}): React.JSX.Element {
  const { addModel, removeModel, updateModel } = useProviderLibraryActions()
  const [activeTab, setActiveTab] = React.useState<DialogTab>('parameters')
  const [modelId, setModelId] = React.useState(model?.modelId ?? '')
  const [displayName, setDisplayName] = React.useState(model?.name ?? '')
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [confirmingDelete, setConfirmingDelete] = React.useState(false)

  // Parameters tab state
  const [context, setContext] = React.useState(
    model?.parameters?.contextWindow !== undefined ? String(model.parameters.contextWindow) : ''
  )
  const [output, setOutput] = React.useState(
    model?.parameters?.maxTokens !== undefined ? String(model.parameters.maxTokens) : ''
  )
  const [temperature, setTemperature] = React.useState(
    model?.parameters?.temperature !== undefined ? String(model.parameters.temperature) : ''
  )
  const [topP, setTopP] = React.useState(
    model?.parameters?.topP !== undefined ? String(model.parameters.topP) : ''
  )
  const [topK, setTopK] = React.useState(
    model?.parameters?.topK !== undefined ? String(model.parameters.topK) : ''
  )
  const [frequencyPenalty, setFrequencyPenalty] = React.useState(
    model?.parameters?.frequencyPenalty !== undefined
      ? String(model.parameters.frequencyPenalty)
      : ''
  )
  const [presencePenalty, setPresencePenalty] = React.useState(
    model?.parameters?.presencePenalty !== undefined ? String(model.parameters.presencePenalty) : ''
  )
  const [seed, setSeed] = React.useState(
    model?.parameters?.seed !== undefined ? String(model.parameters.seed) : ''
  )
  const [stopSequencesRaw, setStopSequencesRaw] = React.useState(
    model?.parameters?.stopSequences?.join(', ') ?? ''
  )

  // Capabilities tab state
  const [capVision, setCapVision] = React.useState<boolean | undefined>(model?.capabilities?.vision)
  const [capToolCalling, setCapToolCalling] = React.useState<boolean | undefined>(
    model?.capabilities?.toolCalling
  )
  const [capReasoning, setCapReasoning] = React.useState<boolean | undefined>(
    model?.capabilities?.reasoning
  )
  const [reasoningLevels, setReasoningLevels] = React.useState<ThinkingEffort[] | undefined>(
    model?.capabilities?.reasoningLevels ? [...model.capabilities.reasoningLevels] : undefined
  )
  const [thinkingBudget, setThinkingBudget] = React.useState(
    model?.parameters?.thinkingBudget !== undefined ? String(model.parameters.thinkingBudget) : ''
  )

  // Advanced tab state
  const [priceInput, setPriceInput] = React.useState(
    model?.pricing?.inputPerMTok !== undefined ? String(model.pricing.inputPerMTok) : ''
  )
  const [priceOutput, setPriceOutput] = React.useState(
    model?.pricing?.outputPerMTok !== undefined ? String(model.pricing.outputPerMTok) : ''
  )
  const [priceCacheRead, setPriceCacheRead] = React.useState(
    model?.pricing?.cacheReadPerMTok !== undefined ? String(model.pricing.cacheReadPerMTok) : ''
  )
  const [priceCacheWrite, setPriceCacheWrite] = React.useState(
    model?.pricing?.cacheWritePerMTok !== undefined ? String(model.pricing.cacheWritePerMTok) : ''
  )
  const [useMaxCompletionTokens, setUseMaxCompletionTokens] = React.useState(
    model?.parameters?.useMaxCompletionTokens ?? false
  )
  const [customHeadersText, setCustomHeadersText] = React.useState(
    model?.parameters?.customHeaders && Object.keys(model.parameters.customHeaders).length > 0
      ? JSON.stringify(model.parameters.customHeaders, null, 2)
      : ''
  )
  const [extraBodyText, setExtraBodyText] = React.useState(
    model?.parameters?.extraBody && Object.keys(model.parameters.extraBody).length > 0
      ? JSON.stringify(model.parameters.extraBody, null, 2)
      : ''
  )

  const maxTemperature = protocol === 'anthropic-compatible' ? 1 : 2
  const supportsTopK = protocol === 'anthropic-compatible' || protocol === 'ollama'
  const supportsPenalties = protocol === 'openai-compatible' || protocol === 'ollama'
  const supportsMaxCompletionTokens = protocol === 'openai-compatible'

  const windowTokens = context.trim() ? Number(context) : undefined
  const outputTokens = output.trim() ? Number(output) : undefined
  const validLimits =
    windowTokens !== undefined
      ? ModelParametersSchema.safeParse({
          contextWindow: windowTokens,
          maxTokens: outputTokens
        })
      : null
  const inputTokens =
    validLimits?.success && windowTokens !== undefined
      ? resolveModelInputLimit(windowTokens, outputTokens)
      : undefined
  const reservedOutputTokens =
    windowTokens !== undefined && inputTokens !== undefined
      ? Math.max(0, windowTokens - inputTokens)
      : undefined
  const inputBudgetPercent =
    windowTokens && inputTokens !== undefined
      ? Math.min(100, Math.max(0, Math.round((inputTokens / windowTokens) * 100)))
      : 0

  const parsedStopSequences = React.useMemo(
    () => parseStopSequences(stopSequencesRaw),
    [stopSequencesRaw]
  )

  // Live JSON validation for Advanced tab
  const headersValidation = React.useMemo(
    () => parseJsonSchemaField(customHeadersText, 'Custom headers', ModelCustomHeadersSchema),
    [customHeadersText]
  )

  const extraBodyValidation = React.useMemo(
    () => parseJsonSchemaField(extraBodyText, 'Extra request body', ModelExtraBodySchema),
    [extraBodyText]
  )

  const activeReasoningLevels: ThinkingEffort[] = reasoningLevels ?? [...THINKING_EFFORTS]
  const missingReasoningLevels = THINKING_EFFORTS.filter(
    (level) => !activeReasoningLevels.includes(level)
  )

  const customizedParametersCount =
    (context.trim() ? 1 : 0) +
    (output.trim() ? 1 : 0) +
    (temperature.trim() ? 1 : 0) +
    (topP.trim() ? 1 : 0) +
    (topK.trim() ? 1 : 0) +
    (frequencyPenalty.trim() ? 1 : 0) +
    (presencePenalty.trim() ? 1 : 0) +
    (seed.trim() ? 1 : 0) +
    (parsedStopSequences.length > 0 ? 1 : 0)

  const customizedCapabilitiesCount =
    (capVision !== undefined ? 1 : 0) +
    (capToolCalling !== undefined ? 1 : 0) +
    (capReasoning !== undefined ? 1 : 0) +
    (reasoningLevels !== undefined ? 1 : 0) +
    (thinkingBudget.trim() ? 1 : 0)

  const customizedAdvancedCount =
    (priceInput.trim() || priceOutput.trim() || priceCacheRead.trim() || priceCacheWrite.trim()
      ? 1
      : 0) +
    (useMaxCompletionTokens ? 1 : 0) +
    (customHeadersText.trim() && customHeadersText.trim() !== '{}' ? 1 : 0) +
    (extraBodyText.trim() && extraBodyText.trim() !== '{}' ? 1 : 0)

  const totalCustomizedCount =
    customizedParametersCount + customizedCapabilitiesCount + customizedAdvancedCount

  const activePresetId = React.useMemo<SamplingPresetId | null>(() => {
    const tempNum = parseOptionalNumber(temperature)
    const topPNum = parseOptionalNumber(topP)
    const hasOtherSampling =
      topK.trim() !== '' || frequencyPenalty.trim() !== '' || presencePenalty.trim() !== ''
    if (tempNum === undefined && topPNum === undefined && !hasOtherSampling) return 'default'
    for (const preset of SAMPLING_PRESETS) {
      if (preset.id === 'default') continue
      if (tempNum === preset.temperature && topPNum === preset.topP) return preset.id
    }
    return null
  }, [frequencyPenalty, presencePenalty, temperature, topK, topP])

  const applySamplingPreset = (preset: (typeof SAMPLING_PRESETS)[number]): void => {
    setError(null)
    if (preset.id === 'default') {
      setTemperature('')
      setTopP('')
      setTopK('')
      setFrequencyPenalty('')
      setPresencePenalty('')
      return
    }
    const clampedTemp =
      preset.temperature !== undefined ? Math.min(maxTemperature, preset.temperature) : undefined
    setTemperature(clampedTemp !== undefined ? String(clampedTemp) : '')
    setTopP(preset.topP !== undefined ? String(preset.topP) : '')
  }

  const resetCapabilities = (): void => {
    setCapVision(undefined)
    setCapToolCalling(undefined)
    setCapReasoning(undefined)
    setReasoningLevels(undefined)
    setThinkingBudget('')
    setError(null)
  }

  const resetAll = (): void => {
    setContext('')
    setOutput('')
    setTemperature('')
    setTopP('')
    setTopK('')
    setFrequencyPenalty('')
    setPresencePenalty('')
    setSeed('')
    setStopSequencesRaw('')
    resetCapabilities()
    setPriceInput('')
    setPriceOutput('')
    setPriceCacheRead('')
    setPriceCacheWrite('')
    setUseMaxCompletionTokens(false)
    setCustomHeadersText('')
    setExtraBodyText('')
    setError(null)
  }

  const toggleReasoningLevel = (level: ThinkingEffort): void => {
    const current = reasoningLevels ?? [...THINKING_EFFORTS]
    const exists = current.includes(level)
    if (exists && current.length === 1) return
    const next = exists
      ? current.filter((item) => item !== level)
      : THINKING_EFFORTS.filter((item) => item === level || current.includes(item))
    setReasoningLevels(sameLevelSelection(next, THINKING_EFFORTS) ? undefined : next)
    setError(null)
  }

  const removeStopSequence = (target: string): void => {
    const next = parsedStopSequences.filter((item) => item !== target)
    setStopSequencesRaw(next.join(', '))
    setError(null)
  }

  async function save(): Promise<void> {
    const id = modelId.trim()
    if (saving || !id) return
    if (!model && models.some((item) => item.modelId === id)) {
      setError('This model already exists. Edit it in the model list.')
      setActiveTab('parameters')
      return
    }

    if (!headersValidation.ok) {
      setError(headersValidation.error)
      setActiveTab('advanced')
      return
    }
    if (!extraBodyValidation.ok) {
      setError(extraBodyValidation.error)
      setActiveTab('advanced')
      return
    }

    const rawParams: ModelParameters = {}
    const assignNum = (
      key:
        | 'contextWindow'
        | 'maxTokens'
        | 'temperature'
        | 'topP'
        | 'topK'
        | 'frequencyPenalty'
        | 'presencePenalty'
        | 'seed'
        | 'thinkingBudget',
      raw: string
    ): void => {
      const value = parseOptionalNumber(raw)
      if (value !== undefined) rawParams[key] = value
    }
    assignNum('contextWindow', context)
    assignNum('maxTokens', output)
    assignNum('temperature', temperature)
    assignNum('topP', topP)
    if (supportsTopK) assignNum('topK', topK)
    if (supportsPenalties) {
      assignNum('frequencyPenalty', frequencyPenalty)
      assignNum('presencePenalty', presencePenalty)
    }
    assignNum('seed', seed)
    if (parsedStopSequences.length > 0) rawParams.stopSequences = parsedStopSequences
    if (supportsMaxCompletionTokens && useMaxCompletionTokens) {
      rawParams.useMaxCompletionTokens = true
    }
    if (capReasoning !== false) assignNum('thinkingBudget', thinkingBudget)
    if (headersValidation.value) rawParams.customHeaders = headersValidation.value
    if (extraBodyValidation.value) rawParams.extraBody = extraBodyValidation.value

    const paramResult = ModelParametersSchema.safeParse(rawParams)
    if (!paramResult.success) {
      const issue = paramResult.error.issues[0]
      setError(issue?.message ?? 'Check model parameters and try again.')
      const pathKey = String(issue?.path[0] ?? '')
      if (pathKey === 'thinkingBudget') setActiveTab('capabilities')
      else if (pathKey === 'customHeaders' || pathKey === 'extraBody') setActiveTab('advanced')
      else setActiveTab('parameters')
      return
    }
    if (
      paramResult.data.temperature !== undefined &&
      paramResult.data.temperature > maxTemperature
    ) {
      setError(
        protocol === 'anthropic-compatible'
          ? 'Anthropic-compatible models require temperature between 0 and 1.'
          : `Temperature must be between 0 and ${maxTemperature}.`
      )
      setActiveTab('parameters')
      return
    }

    const rawCaps: ModelCapabilities = {}
    if (capVision !== undefined) rawCaps.vision = capVision
    if (capToolCalling !== undefined) rawCaps.toolCalling = capToolCalling
    if (capReasoning !== undefined) rawCaps.reasoning = capReasoning
    if (capReasoning !== false && reasoningLevels?.length) {
      rawCaps.reasoningLevels = reasoningLevels
    }
    const capsResult = ModelCapabilitiesSchema.safeParse(rawCaps)
    if (!capsResult.success) {
      setError(capsResult.error.issues[0]?.message ?? 'Invalid capability overrides.')
      setActiveTab('capabilities')
      return
    }

    const rawPricing: ModelPricing = {}
    const assignPrice = (key: keyof ModelPricing, raw: string): void => {
      const value = parseOptionalNumber(raw)
      if (value !== undefined) rawPricing[key] = value
    }
    assignPrice('inputPerMTok', priceInput)
    assignPrice('outputPerMTok', priceOutput)
    assignPrice('cacheReadPerMTok', priceCacheRead)
    assignPrice('cacheWritePerMTok', priceCacheWrite)
    const pricingResult = ModelPricingSchema.safeParse(rawPricing)
    if (!pricingResult.success) {
      setError(pricingResult.error.issues[0]?.message ?? 'Invalid pricing values.')
      setActiveTab('advanced')
      return
    }

    const parameters: ModelParameters | undefined = Object.keys(paramResult.data).length
      ? paramResult.data
      : undefined
    const capabilities: ModelCapabilities | undefined = Object.keys(capsResult.data).length
      ? capsResult.data
      : undefined
    const pricing: ModelPricing | undefined = Object.keys(pricingResult.data).length
      ? pricingResult.data
      : undefined

    setSaving(true)
    try {
      if (model) {
        await updateModel(model.id, {
          displayName: displayName.trim() || id,
          parameters,
          capabilities,
          pricing
        })
      } else {
        const request: AddModelRequest = {
          modelId: id,
          provider: providerId,
          displayName: displayName.trim() || undefined,
          parameters
        }
        if (capabilities) request.capabilities = capabilities
        if (pricing) request.pricing = pricing
        await addModel(request)
      }
      onSaved()
    } catch (cause) {
      setError(
        cleanIpcMessage(
          cause,
          'Could not save this model. Check your provider settings and try again.'
        )
      )
      setSaving(false)
    }
  }

  async function deleteModel(): Promise<void> {
    if (!model || saving) return
    setSaving(true)
    setError(null)
    try {
      await removeModel(model.id)
      onSaved()
    } catch (cause) {
      setError(cleanIpcMessage(cause, 'Could not delete this model. Try again.'))
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent
        className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] font-sans sm:max-w-148"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          trigger?.focus()
        }}
      >
        <DialogHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-2 pr-6">
            <div className="min-w-0 space-y-1">
              <DialogTitle className="truncate font-serif text-xl font-semibold tracking-heading text-text-primary">
                {model ? 'Edit model' : 'Add model'}
              </DialogTitle>
              <DialogDescription className="flex flex-wrap items-center gap-2 text-[13px] text-text-secondary">
                {model ? (
                  <span className="truncate font-medium text-text-primary">
                    {displayName.trim() || model.name}
                  </span>
                ) : null}
                <span className="truncate">{providerLabel}</span>
                {model ? (
                  <code className="max-w-64 truncate rounded bg-surface-well px-1.5 py-0.5 font-mono text-[11px] text-text-primary">
                    {model.modelId}
                  </code>
                ) : null}
              </DialogDescription>
            </div>
            {totalCustomizedCount > 0 ? (
              <div className="flex shrink-0 items-center gap-1.5">
                <Badge
                  className="font-normal tabular-nums"
                  ink={false}
                  size="sm"
                  variant="secondary"
                >
                  {totalCustomizedCount} customized
                </Badge>
                <Button
                  className="h-6 px-2 text-xs text-text-secondary hover:text-text-primary"
                  disabled={saving}
                  ink={false}
                  onClick={resetAll}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <RotateCcwIcon aria-hidden="true" className="size-3" />
                  Reset all
                </Button>
              </div>
            ) : null}
          </div>
        </DialogHeader>

        <form
          className="flex min-h-0 flex-1 flex-col"
          onChange={() => setError(null)}
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <Tabs
            className="flex min-h-0 flex-1 flex-col gap-3"
            ink={false}
            onValueChange={(next) => {
              if (next === 'parameters' || next === 'capabilities' || next === 'advanced') {
                setActiveTab(next)
              }
            }}
            value={activeTab}
          >
            <TabsList className="w-full shrink-0" variant="segmented">
              <TabsTrigger className="gap-1.5" value="parameters">
                <span>Parameters</span>
                {customizedParametersCount > 0 ? (
                  <span className="rounded-full bg-surface-well-strong px-1.5 text-[10px] tabular-nums text-text-secondary">
                    {customizedParametersCount}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger className="gap-1.5" value="capabilities">
                <span>Capabilities</span>
                {customizedCapabilitiesCount > 0 ? (
                  <span className="rounded-full bg-surface-well-strong px-1.5 text-[10px] tabular-nums text-text-secondary">
                    {customizedCapabilitiesCount}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger className="gap-1.5" value="advanced">
                <span>Advanced</span>
                {customizedAdvancedCount > 0 ? (
                  <span className="rounded-full bg-surface-well-strong px-1.5 text-[10px] tabular-nums text-text-secondary">
                    {customizedAdvancedCount}
                  </span>
                ) : null}
              </TabsTrigger>
            </TabsList>

            <DialogBody className="-mx-(--dialog-p) px-(--dialog-p) py-1">
              <fieldset className="min-w-0" disabled={saving}>
                <TabsContent className="space-y-4" value="parameters">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="model-id">Model ID</FieldLabel>
                      <Input
                        className="font-mono"
                        id="model-id"
                        ink={false}
                        placeholder="e.g. gpt-4o"
                        readOnly={Boolean(model)}
                        value={modelId}
                        onChange={(event) => setModelId(event.target.value)}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="model-name">Display name</FieldLabel>
                      <Input
                        id="model-name"
                        ink={false}
                        name="displayName"
                        placeholder={modelId.trim() || 'Optional'}
                        value={displayName}
                        onChange={(event) => setDisplayName(event.target.value)}
                      />
                    </Field>
                  </div>

                  <div className="space-y-2 border-t border-border-hairline pt-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-text-secondary">
                        Parameter presets
                      </span>
                    </div>
                    <div
                      aria-label="Parameter presets"
                      className="flex flex-wrap gap-1.5"
                      role="group"
                    >
                      {SAMPLING_PRESETS.map((preset) => {
                        const active = activePresetId === preset.id
                        return (
                          <Button
                            aria-pressed={active}
                            className="h-6.5 rounded-full px-2.5 text-xs"
                            ink={false}
                            key={preset.id}
                            onClick={() => applySamplingPreset(preset)}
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
                          onChange={(next) => {
                            setContext(next)
                            setError(null)
                          }}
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
                              onClick={() => {
                                setContext(String(size))
                                setError(null)
                              }}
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
                          onChange={(next) => {
                            setOutput(next)
                            setError(null)
                          }}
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
                              onClick={() => {
                                setOutput(String(size))
                                setError(null)
                              }}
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
                              onClick={() => {
                                setContext('')
                                setOutput('')
                                setError(null)
                              }}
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
                      onChange={setTemperature}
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
                        protocol === 'anthropic-compatible' &&
                        temperature.trim() !== '' &&
                        topP.trim() !== ''
                          ? 'Anthropic rejects sending both Temperature and Top P together; Temperature takes precedence until cleared.'
                          : undefined
                      }
                      onChange={setTopP}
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
                            onValueChange={(next) => {
                              setTopK(next)
                              setError(null)
                            }}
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
                          onChange={setFrequencyPenalty}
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
                          onChange={setPresencePenalty}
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
                          onValueChange={(next) => {
                            setSeed(next)
                            setError(null)
                          }}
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
                          placeholder="Comma-separated, e.g. ###, END"
                          value={stopSequencesRaw}
                          onChange={(event) => {
                            setStopSequencesRaw(event.target.value)
                            setError(null)
                          }}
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
                                  onClick={() => removeStopSequence(seq)}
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

                <TabsContent className="space-y-4" value="capabilities">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-medium text-text-primary">Model capabilities</p>
                      <p className="text-[11px] text-text-tertiary">
                        Vision and tool calling are catalog labels for filtering. Reasoning settings
                        affect requests.
                      </p>
                    </div>
                    {customizedCapabilitiesCount > 0 ? (
                      <Button
                        className="h-6 px-2 text-xs text-text-secondary hover:text-text-primary"
                        ink={false}
                        onClick={resetCapabilities}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <RotateCcwIcon aria-hidden="true" className="size-3" />
                        Reset capabilities
                      </Button>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-border-hairline bg-surface-well px-3 py-2.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <EyeIcon
                          aria-hidden="true"
                          className="size-4 shrink-0 text-text-secondary"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-text-primary">
                              Vision
                            </span>
                            {capVision === undefined ? (
                              <span className="text-[10px] text-text-tertiary">(auto)</span>
                            ) : null}
                          </div>
                          <p className="truncate text-[11px] text-text-tertiary">
                            Image input support
                          </p>
                        </div>
                      </div>
                      <Toggle
                        aria-label="Vision capability"
                        checked={capVision ?? false}
                        ink={false}
                        onCheckedChange={(checked) => {
                          setCapVision(checked)
                          setError(null)
                        }}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-lg border border-border-hairline bg-surface-well px-3 py-2.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <WrenchIcon
                          aria-hidden="true"
                          className="size-4 shrink-0 text-text-secondary"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-text-primary">
                              Tool calling
                            </span>
                            {capToolCalling === undefined ? (
                              <span className="text-[10px] text-text-tertiary">(auto)</span>
                            ) : null}
                          </div>
                          <p className="truncate text-[11px] text-text-tertiary">
                            Function &amp; workspace tools
                          </p>
                        </div>
                      </div>
                      <Toggle
                        aria-label="Tool calling capability"
                        checked={capToolCalling ?? false}
                        ink={false}
                        onCheckedChange={(checked) => {
                          setCapToolCalling(checked)
                          setError(null)
                        }}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-lg border border-border-hairline bg-surface-well px-3 py-2.5 sm:col-span-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <BrainIcon
                          aria-hidden="true"
                          className="size-4 shrink-0 text-text-secondary"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-text-primary">
                              Reasoning / Thinking
                            </span>
                            {capReasoning === undefined ? (
                              <span className="text-[10px] text-text-tertiary">(auto)</span>
                            ) : null}
                          </div>
                          <p className="text-[11px] text-text-tertiary">
                            Turn off to hide thinking controls and omit reasoning parameters on the
                            wire.
                          </p>
                        </div>
                      </div>
                      <Toggle
                        aria-label="Reasoning capability"
                        checked={capReasoning !== false}
                        ink={false}
                        onCheckedChange={(checked) => {
                          setCapReasoning(checked)
                          setError(null)
                        }}
                      />
                    </div>
                  </div>

                  {capReasoning !== false ? (
                    <div className="space-y-4 border-t border-border-hairline pt-3.5">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-text-primary">
                            Reasoning levels
                          </span>
                          {reasoningLevels === undefined ? (
                            <span className="text-[11px] text-text-tertiary">(auto)</span>
                          ) : (
                            <Button
                              className="h-5 px-1.5 text-[11px]"
                              ink={false}
                              onClick={() => setReasoningLevels(undefined)}
                              size="xs"
                              type="button"
                              variant="ghost"
                            >
                              Reset levels
                            </Button>
                          )}
                        </div>
                        <div
                          aria-label="Reasoning levels"
                          className="flex flex-wrap gap-1.5"
                          role="group"
                        >
                          {THINKING_EFFORTS.map((level) => {
                            const active = activeReasoningLevels.includes(level)
                            const isLastActive = active && activeReasoningLevels.length === 1
                            return (
                              <Button
                                aria-pressed={active}
                                className="h-7 rounded-md px-3 text-xs"
                                disabled={isLastActive}
                                ink={false}
                                key={level}
                                onClick={() => toggleReasoningLevel(level)}
                                size="xs"
                                type="button"
                                variant={active ? 'secondary' : 'outline'}
                              >
                                {REASONING_LEVEL_LABELS[level]}
                              </Button>
                            )
                          })}
                        </div>
                        <p className="text-[11px] text-text-tertiary">
                          Select which effort levels this model accepts. Unselected levels snap to
                          the closest supported level.
                        </p>

                        {missingReasoningLevels.length > 0 ? (
                          <div className="space-y-1.5 pt-1">
                            <p className="text-[11px] font-medium text-text-secondary">
                              Level snapping
                            </p>
                            <div className="divide-y divide-border-hairline rounded-lg border border-border-hairline bg-surface-well">
                              {missingReasoningLevels.map((level) => {
                                const snapped = snapReasoningEffort(level, activeReasoningLevels)
                                return (
                                  <div
                                    className="flex items-center gap-2 px-3 py-1.5 text-xs"
                                    key={level}
                                  >
                                    <span className="w-16 text-text-tertiary">
                                      {REASONING_LEVEL_LABELS[level]}
                                    </span>
                                    <ArrowRightIcon
                                      aria-hidden="true"
                                      className="size-3 text-text-tertiary"
                                    />
                                    <span className="font-medium text-text-primary">
                                      {REASONING_LEVEL_LABELS[snapped]}
                                    </span>
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        ) : null}
                      </div>

                      <div className="space-y-2 border-t border-border-hairline pt-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <FieldLabel htmlFor="model-thinking-budget">
                              Thinking budget (tokens)
                            </FieldLabel>
                            <SettingsHelpTip
                              content="Explicit token budget (1,024–262,144) for budget-mode thinking on Anthropic and compatible gateways."
                              label="About thinking budget"
                            />
                          </div>
                          <SettingsNumberField
                            aria-label="Thinking budget"
                            className="w-44"
                            clearLabel="Reset thinking budget to Auto"
                            coarseStep={4_096}
                            disabled={saving}
                            emptyStartValue={16_384}
                            id="model-thinking-budget"
                            max={262_144}
                            min={1_024}
                            nullable
                            onValueChange={(next) => {
                              setThinkingBudget(next)
                              setError(null)
                            }}
                            placeholder="Auto"
                            step={1_024}
                            unit="tok"
                            value={thinkingBudget}
                          />
                        </div>
                        <div
                          aria-label="Thinking budget presets"
                          className="flex flex-wrap gap-1.5"
                          role="group"
                        >
                          {THINKING_BUDGET_PRESETS.map(([label, tokens]) => {
                            const active = Number(thinkingBudget) === tokens
                            return (
                              <Button
                                aria-label={`Thinking budget ${label}`}
                                aria-pressed={active}
                                className="h-6 rounded-full px-2.5 text-[11px] tabular-nums"
                                ink={false}
                                key={tokens}
                                onClick={() => {
                                  setThinkingBudget(String(tokens))
                                  setError(null)
                                }}
                                size="xs"
                                type="button"
                                variant={active ? 'secondary' : 'outline'}
                              >
                                {label}
                              </Button>
                            )
                          })}
                        </div>
                      </div>
                    </div>
                  ) : null}
                </TabsContent>

                <TabsContent className="space-y-4" value="advanced">
                  <div className="space-y-2">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs font-medium text-text-primary">Pricing</span>
                      <span className="text-[11px] text-text-tertiary">USD / 1M tokens</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <Field>
                        <FieldLabel className="text-xs text-text-secondary" htmlFor="price-input">
                          Input
                        </FieldLabel>
                        <Input
                          className="settings-number-bare h-8 font-mono text-xs tabular-nums"
                          id="price-input"
                          ink={false}
                          min={0}
                          placeholder="Auto"
                          step="any"
                          type="number"
                          value={priceInput}
                          onChange={(event) => setPriceInput(event.target.value)}
                        />
                      </Field>
                      <Field>
                        <FieldLabel className="text-xs text-text-secondary" htmlFor="price-output">
                          Output
                        </FieldLabel>
                        <Input
                          className="settings-number-bare h-8 font-mono text-xs tabular-nums"
                          id="price-output"
                          ink={false}
                          min={0}
                          placeholder="Auto"
                          step="any"
                          type="number"
                          value={priceOutput}
                          onChange={(event) => setPriceOutput(event.target.value)}
                        />
                      </Field>
                      <Field>
                        <FieldLabel
                          className="text-xs text-text-secondary"
                          htmlFor="price-cache-read"
                        >
                          Cache read
                        </FieldLabel>
                        <Input
                          className="settings-number-bare h-8 font-mono text-xs tabular-nums"
                          id="price-cache-read"
                          ink={false}
                          min={0}
                          placeholder="Auto"
                          step="any"
                          type="number"
                          value={priceCacheRead}
                          onChange={(event) => setPriceCacheRead(event.target.value)}
                        />
                      </Field>
                      <Field>
                        <FieldLabel
                          className="text-xs text-text-secondary"
                          htmlFor="price-cache-write"
                        >
                          Cache write
                        </FieldLabel>
                        <Input
                          className="settings-number-bare h-8 font-mono text-xs tabular-nums"
                          id="price-cache-write"
                          ink={false}
                          min={0}
                          placeholder="Auto"
                          step="any"
                          type="number"
                          value={priceCacheWrite}
                          onChange={(event) => setPriceCacheWrite(event.target.value)}
                        />
                      </Field>
                    </div>
                  </div>

                  {supportsMaxCompletionTokens ? (
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-border-hairline bg-surface-well px-3 py-2.5">
                      <div className="min-w-0 space-y-0.5">
                        <label
                          className="text-xs font-medium text-text-primary"
                          htmlFor="model-use-max-completion-tokens"
                        >
                          Use{' '}
                          <code className="rounded bg-inline-code px-1 py-0.5 font-mono text-[11px]">
                            max_completion_tokens
                          </code>
                        </label>
                        <p className="text-[11px] text-text-tertiary">
                          Send <code className="font-mono">max_completion_tokens</code> instead of{' '}
                          <code className="font-mono">max_tokens</code> (required by o-series and
                          GPT-5 models).
                        </p>
                      </div>
                      <Toggle
                        aria-label="Use max_completion_tokens"
                        checked={useMaxCompletionTokens}
                        id="model-use-max-completion-tokens"
                        ink={false}
                        onCheckedChange={(checked) => {
                          setUseMaxCompletionTokens(checked)
                          setError(null)
                        }}
                      />
                    </div>
                  ) : null}

                  <Field invalid={!headersValidation.ok}>
                    <FieldLabel htmlFor="model-custom-headers">
                      Per-model custom headers (JSON)
                    </FieldLabel>
                    <Textarea
                      aria-invalid={!headersValidation.ok || undefined}
                      className="min-h-20 font-mono text-xs"
                      id="model-custom-headers"
                      ink={false}
                      placeholder={'{\n  "X-Custom-Header": "value"\n}'}
                      spellCheck={false}
                      value={customHeadersText}
                      onChange={(event) => {
                        setCustomHeadersText(event.target.value)
                        setError(null)
                      }}
                    />
                    {!headersValidation.ok ? (
                      <p className="text-xs text-danger" role="alert">
                        {headersValidation.error}
                      </p>
                    ) : (
                      <p className="text-[11px] text-text-tertiary">
                        Merged over provider headers for requests to this model.
                      </p>
                    )}
                  </Field>

                  <Field invalid={!extraBodyValidation.ok}>
                    <FieldLabel htmlFor="model-extra-body">Extra request body (JSON)</FieldLabel>
                    <Textarea
                      aria-invalid={!extraBodyValidation.ok || undefined}
                      className="min-h-24 font-mono text-xs"
                      id="model-extra-body"
                      ink={false}
                      placeholder={
                        '{\n  "chat_template_kwargs": {\n    "enable_thinking": false\n  }\n}'
                      }
                      spellCheck={false}
                      value={extraBodyText}
                      onChange={(event) => {
                        setExtraBodyText(event.target.value)
                        setError(null)
                      }}
                    />
                    {!extraBodyValidation.ok ? (
                      <p className="text-xs text-danger" role="alert">
                        {extraBodyValidation.error}
                      </p>
                    ) : (
                      <p className="text-[11px] text-text-tertiary">
                        Shallow-merged into every JSON request body (for example{' '}
                        <code className="font-mono">
                          {`{"chat_template_kwargs": {"enable_thinking": false}}`}
                        </code>
                        ). <code className="font-mono">model</code> and{' '}
                        <code className="font-mono">stream</code> are always preserved.
                      </p>
                    )}
                  </Field>
                </TabsContent>
              </fieldset>
            </DialogBody>
          </Tabs>

          {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}

          <DialogFooter className="mt-4">
            {model?.manual ? (
              confirmingDelete ? (
                <Button
                  className="mr-auto"
                  disabled={saving}
                  ink={false}
                  onClick={() => void deleteModel()}
                  size="sm"
                  type="button"
                  variant="destructive"
                >
                  Confirm delete
                </Button>
              ) : (
                <Button
                  className="mr-auto text-danger hover:bg-danger-surface hover:text-danger"
                  disabled={saving}
                  ink={false}
                  onClick={() => setConfirmingDelete(true)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon />
                  Delete model
                </Button>
              )
            ) : null}
            <Button
              disabled={saving}
              ink={false}
              onClick={() => {
                if (confirmingDelete) setConfirmingDelete(false)
                else onClose()
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {confirmingDelete ? 'Back' : 'Cancel'}
            </Button>
            {!confirmingDelete ? (
              <Button disabled={saving || !modelId.trim()} ink={true} size="sm" type="submit">
                {saving ? 'Saving…' : model ? 'Save model' : 'Add model'}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { ModelDialog, type ModelEditor }
