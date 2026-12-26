import { resolveModelInputLimit } from '@mico/protocol'
import {
  type CatalogModel,
  useProviderLibraryActions
} from '@renderer/components/providers/provider-library'
import type { ProviderConfiguration, ThinkingEffort } from '@shared/data/schemas/provider'
import type { AddModelRequest } from '@shared/ipc/schemas/providers'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import {
  buildValidatedModelPayload,
  isValidTokenLimits,
  parseModelCustomHeadersJson,
  parseModelExtraBodyJson,
  parseOptionalNumber,
  parseStopSequences,
  SAMPLING_PRESETS,
  sameLevelSelection,
  type SamplingPreset,
  type SamplingPresetId,
  THINKING_EFFORTS
} from './model-validation'

type DialogTab = 'parameters' | 'capabilities' | 'advanced'

type ModelEditor = {
  model?: CatalogModel
  trigger?: HTMLButtonElement
}

function useModelDialogForm({
  model,
  models,
  providerId,
  protocol,
  onSaved
}: {
  model?: CatalogModel
  models: CatalogModel[]
  providerId: string
  protocol: ProviderConfiguration['provider']
  onSaved: () => void
}) {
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
  const limitsValid = windowTokens !== undefined && isValidTokenLimits(windowTokens, outputTokens)
  const inputTokens =
    limitsValid && windowTokens !== undefined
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
  const headersValidation = React.useMemo(
    () => parseModelCustomHeadersJson(customHeadersText),
    [customHeadersText]
  )
  const extraBodyValidation = React.useMemo(
    () => parseModelExtraBodyJson(extraBodyText),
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

  const applySamplingPreset = (preset: SamplingPreset): void => {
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
    setStopSequencesRaw(parsedStopSequences.filter((item) => item !== target).join(', '))
    setError(null)
  }

  const save = async (): Promise<void> => {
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

    const built = buildValidatedModelPayload({
      protocol,
      maxTemperature,
      supportsTopK,
      supportsPenalties,
      supportsMaxCompletionTokens,
      context,
      output,
      temperature,
      topP,
      topK,
      frequencyPenalty,
      presencePenalty,
      seed,
      parsedStopSequences,
      useMaxCompletionTokens,
      capVision,
      capToolCalling,
      capReasoning,
      reasoningLevels,
      thinkingBudget,
      priceInput,
      priceOutput,
      priceCacheRead,
      priceCacheWrite,
      headersValue: headersValidation.value,
      extraBodyValue: extraBodyValidation.value
    })
    if (!built.ok) {
      setError(built.error)
      setActiveTab(built.tab)
      return
    }

    setSaving(true)
    try {
      if (model) {
        await updateModel(model.id, {
          displayName: displayName.trim() || id,
          parameters: built.parameters,
          capabilities: built.capabilities,
          pricing: built.pricing
        })
      } else {
        const request: AddModelRequest = {
          modelId: id,
          provider: providerId,
          displayName: displayName.trim() || undefined,
          parameters: built.parameters
        }
        if (built.capabilities) request.capabilities = built.capabilities
        if (built.pricing) request.pricing = built.pricing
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

  const deleteModel = async (): Promise<void> => {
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

  return {
    activeTab,
    setActiveTab,
    modelId,
    setModelId,
    displayName,
    setDisplayName,
    error,
    setError,
    saving,
    confirmingDelete,
    setConfirmingDelete,
    context,
    setContext,
    output,
    setOutput,
    temperature,
    setTemperature,
    topP,
    setTopP,
    topK,
    setTopK,
    frequencyPenalty,
    setFrequencyPenalty,
    presencePenalty,
    setPresencePenalty,
    seed,
    setSeed,
    stopSequencesRaw,
    setStopSequencesRaw,
    parsedStopSequences,
    capVision,
    setCapVision,
    capToolCalling,
    setCapToolCalling,
    capReasoning,
    setCapReasoning,
    reasoningLevels,
    setReasoningLevels,
    activeReasoningLevels,
    missingReasoningLevels,
    thinkingBudget,
    setThinkingBudget,
    priceInput,
    setPriceInput,
    priceOutput,
    setPriceOutput,
    priceCacheRead,
    setPriceCacheRead,
    priceCacheWrite,
    setPriceCacheWrite,
    useMaxCompletionTokens,
    setUseMaxCompletionTokens,
    customHeadersText,
    setCustomHeadersText,
    extraBodyText,
    setExtraBodyText,
    headersValidation,
    extraBodyValidation,
    maxTemperature,
    supportsTopK,
    supportsPenalties,
    supportsMaxCompletionTokens,
    windowTokens,
    outputTokens,
    inputTokens,
    reservedOutputTokens,
    inputBudgetPercent,
    customizedParametersCount,
    customizedCapabilitiesCount,
    customizedAdvancedCount,
    totalCustomizedCount,
    activePresetId,
    applySamplingPreset,
    resetCapabilities,
    resetAll,
    toggleReasoningLevel,
    removeStopSequence,
    save,
    deleteModel
  }
}

export { type DialogTab, type ModelEditor, useModelDialogForm }
