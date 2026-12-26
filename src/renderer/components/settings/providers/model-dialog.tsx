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
  Tabs,
  TabsList,
  TabsTrigger
} from '@mico/ui'
import type { CatalogModel } from '@renderer/components/providers/provider-library'
import type { ProviderConfiguration } from '@shared/data/schemas/provider'
import { RotateCcwIcon, Trash2Icon } from 'lucide-react'
import type * as React from 'react'

import { SettingsAlert } from '../settings-shell'
import '../settings-controls.css'
import { ModelCapabilitiesSection } from './model-capabilities-section'
import { ModelParametersSection } from './model-parameters-section'
import { ModelPricingSection } from './model-pricing-section'
import { type ModelEditor, useModelDialogForm } from './use-model-dialog-form'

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
  const form = useModelDialogForm({ model, models, providerId, protocol, onSaved })

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !form.saving) onClose()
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
                    {form.displayName.trim() || model.name}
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
            {form.totalCustomizedCount > 0 ? (
              <div className="flex shrink-0 items-center gap-1.5">
                <Badge
                  className="font-normal tabular-nums"
                  ink={false}
                  size="sm"
                  variant="secondary"
                >
                  {form.totalCustomizedCount} customized
                </Badge>
                <Button
                  className="h-6 px-2 text-xs text-text-secondary hover:text-text-primary"
                  disabled={form.saving}
                  ink={false}
                  onClick={form.resetAll}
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
          onChange={() => form.setError(null)}
          onSubmit={(event) => {
            event.preventDefault()
            void form.save()
          }}
        >
          <Tabs
            className="flex min-h-0 flex-1 flex-col gap-3"
            ink={false}
            onValueChange={(next) => {
              if (next === 'parameters' || next === 'capabilities' || next === 'advanced') {
                form.setActiveTab(next)
              }
            }}
            value={form.activeTab}
          >
            <TabsList className="w-full shrink-0" variant="segmented">
              <TabsTrigger className="gap-1.5" value="parameters">
                <span>Parameters</span>
                {form.customizedParametersCount > 0 ? (
                  <span className="rounded-full bg-surface-well-strong px-1.5 text-[10px] tabular-nums text-text-secondary">
                    {form.customizedParametersCount}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger className="gap-1.5" value="capabilities">
                <span>Capabilities</span>
                {form.customizedCapabilitiesCount > 0 ? (
                  <span className="rounded-full bg-surface-well-strong px-1.5 text-[10px] tabular-nums text-text-secondary">
                    {form.customizedCapabilitiesCount}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger className="gap-1.5" value="advanced">
                <span>Advanced</span>
                {form.customizedAdvancedCount > 0 ? (
                  <span className="rounded-full bg-surface-well-strong px-1.5 text-[10px] tabular-nums text-text-secondary">
                    {form.customizedAdvancedCount}
                  </span>
                ) : null}
              </TabsTrigger>
            </TabsList>

            <DialogBody className="-mx-(--dialog-p) px-(--dialog-p) py-1">
              <fieldset className="min-w-0" disabled={form.saving}>
                <ModelParametersSection
                  activePresetId={form.activePresetId}
                  context={form.context}
                  displayName={form.displayName}
                  frequencyPenalty={form.frequencyPenalty}
                  inputBudgetPercent={form.inputBudgetPercent}
                  inputTokens={form.inputTokens}
                  isEditing={Boolean(model)}
                  maxTemperature={form.maxTemperature}
                  modelId={form.modelId}
                  onApplyPreset={form.applySamplingPreset}
                  onContextChange={(next) => {
                    form.setContext(next)
                    form.setError(null)
                  }}
                  onDisplayNameChange={form.setDisplayName}
                  onFrequencyPenaltyChange={form.setFrequencyPenalty}
                  onModelIdChange={form.setModelId}
                  onOutputChange={(next) => {
                    form.setOutput(next)
                    form.setError(null)
                  }}
                  onPresencePenaltyChange={form.setPresencePenalty}
                  onRemoveStopSequence={form.removeStopSequence}
                  onResetLimits={() => {
                    form.setContext('')
                    form.setOutput('')
                    form.setError(null)
                  }}
                  onSeedChange={(next) => {
                    form.setSeed(next)
                    form.setError(null)
                  }}
                  onStopSequencesChange={(next) => {
                    form.setStopSequencesRaw(next)
                    form.setError(null)
                  }}
                  onTemperatureChange={form.setTemperature}
                  onTopKChange={(next) => {
                    form.setTopK(next)
                    form.setError(null)
                  }}
                  onTopPChange={form.setTopP}
                  output={form.output}
                  outputTokens={form.outputTokens}
                  parsedStopSequences={form.parsedStopSequences}
                  presencePenalty={form.presencePenalty}
                  protocol={protocol}
                  reservedOutputTokens={form.reservedOutputTokens}
                  saving={form.saving}
                  seed={form.seed}
                  stopSequencesRaw={form.stopSequencesRaw}
                  supportsPenalties={form.supportsPenalties}
                  supportsTopK={form.supportsTopK}
                  temperature={form.temperature}
                  topK={form.topK}
                  topP={form.topP}
                  windowTokens={form.windowTokens}
                />

                <ModelCapabilitiesSection
                  activeReasoningLevels={form.activeReasoningLevels}
                  capReasoning={form.capReasoning}
                  capToolCalling={form.capToolCalling}
                  capVision={form.capVision}
                  customizedCount={form.customizedCapabilitiesCount}
                  missingReasoningLevels={form.missingReasoningLevels}
                  onReasoningChange={(checked) => {
                    form.setCapReasoning(checked)
                    form.setError(null)
                  }}
                  onResetCapabilities={form.resetCapabilities}
                  onResetReasoningLevels={() => form.setReasoningLevels(undefined)}
                  onThinkingBudgetChange={(next) => {
                    form.setThinkingBudget(next)
                    form.setError(null)
                  }}
                  onToggleReasoningLevel={form.toggleReasoningLevel}
                  onToolCallingChange={(checked) => {
                    form.setCapToolCalling(checked)
                    form.setError(null)
                  }}
                  onVisionChange={(checked) => {
                    form.setCapVision(checked)
                    form.setError(null)
                  }}
                  reasoningLevels={form.reasoningLevels}
                  saving={form.saving}
                  thinkingBudget={form.thinkingBudget}
                />

                <ModelPricingSection
                  customHeadersText={form.customHeadersText}
                  extraBodyError={
                    form.extraBodyValidation.ok ? undefined : form.extraBodyValidation.error
                  }
                  extraBodyText={form.extraBodyText}
                  headersError={
                    form.headersValidation.ok ? undefined : form.headersValidation.error
                  }
                  onCustomHeadersChange={(next) => {
                    form.setCustomHeadersText(next)
                    form.setError(null)
                  }}
                  onExtraBodyChange={(next) => {
                    form.setExtraBodyText(next)
                    form.setError(null)
                  }}
                  onPriceCacheReadChange={form.setPriceCacheRead}
                  onPriceCacheWriteChange={form.setPriceCacheWrite}
                  onPriceInputChange={form.setPriceInput}
                  onPriceOutputChange={form.setPriceOutput}
                  onUseMaxCompletionTokensChange={(checked) => {
                    form.setUseMaxCompletionTokens(checked)
                    form.setError(null)
                  }}
                  priceCacheRead={form.priceCacheRead}
                  priceCacheWrite={form.priceCacheWrite}
                  priceInput={form.priceInput}
                  priceOutput={form.priceOutput}
                  supportsMaxCompletionTokens={form.supportsMaxCompletionTokens}
                  useMaxCompletionTokens={form.useMaxCompletionTokens}
                />
              </fieldset>
            </DialogBody>
          </Tabs>

          {form.error ? (
            <SettingsAlert className="mt-3 shrink-0">{form.error}</SettingsAlert>
          ) : null}

          <DialogFooter className="mt-4">
            {model?.manual ? (
              form.confirmingDelete ? (
                <Button
                  className="mr-auto"
                  disabled={form.saving}
                  ink={false}
                  onClick={() => void form.deleteModel()}
                  size="sm"
                  type="button"
                  variant="destructive"
                >
                  Confirm delete
                </Button>
              ) : (
                <Button
                  className="mr-auto text-danger hover:bg-danger-surface hover:text-danger"
                  disabled={form.saving}
                  ink={false}
                  onClick={() => form.setConfirmingDelete(true)}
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
              disabled={form.saving}
              ink={false}
              onClick={() => {
                if (form.confirmingDelete) form.setConfirmingDelete(false)
                else onClose()
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {form.confirmingDelete ? 'Back' : 'Cancel'}
            </Button>
            {!form.confirmingDelete ? (
              <Button
                disabled={form.saving || !form.modelId.trim()}
                ink={true}
                size="sm"
                type="submit"
              >
                {form.saving ? 'Saving…' : model ? 'Save model' : 'Add model'}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { ModelDialog, type ModelEditor }
