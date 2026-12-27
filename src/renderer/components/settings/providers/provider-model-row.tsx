import { Badge, Button, IconTooltipButton, Toggle } from '@mico/ui'
import {
  formatCompactTokens,
  formatModelPricingHint,
  formatModelSummary,
  hasCustomSamplingOrAdvancedParams
} from '@renderer/components/providers/model-summary'
import type { CatalogModel } from '@renderer/components/providers/provider-library'
import { BrainIcon, EyeIcon, SlidersHorizontalIcon, StarIcon, WrenchIcon } from 'lucide-react'
import * as React from 'react'

interface ProviderModelRowProps {
  model: CatalogModel
  isDefaultModel: boolean
  available: boolean
  onEdit: (model: CatalogModel, trigger?: HTMLButtonElement) => void
  onSelectDefault: (modelId: string) => void
  onToggle: (model: CatalogModel, enabled: boolean) => void
}

const ProviderModelRow = React.memo(function ProviderModelRow({
  model,
  isDefaultModel,
  available,
  onEdit,
  onSelectDefault,
  onToggle
}: ProviderModelRowProps): React.JSX.Element {
  const isTuned = hasCustomSamplingOrAdvancedParams(model)
  const pricingHint = formatModelPricingHint(model.pricing)
  const contextWindow = model.parameters?.contextWindow
  const maxTokens = model.parameters?.maxTokens
  const temperature = model.parameters?.temperature
  const hasCapabilities = Boolean(
    model.capabilities?.reasoning === true ||
      model.capabilities?.toolCalling === true ||
      model.capabilities?.vision === true
  )
  const hasSecondaryRow = Boolean(
    model.name !== model.modelId ||
      contextWindow ||
      maxTokens ||
      temperature !== undefined ||
      pricingHint ||
      hasCapabilities
  )

  return (
    <div
      className="group/model flex cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-[background-color] duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none"
      onClick={(event) => {
        if (window.getSelection()?.toString()) return
        if (event.target instanceof Element && event.target.closest('button, [role="switch"]')) {
          return
        }
        const editButton = event.currentTarget.querySelector<HTMLButtonElement>(
          '[data-slot="model-edit-trigger"]'
        )
        onEdit(model, editButton ?? undefined)
      }}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`truncate text-[13px] font-medium ${
              model.enabled ? 'text-text-primary' : 'text-text-secondary'
            }`}
            title={model.name}
          >
            {model.name}
          </span>
          {isDefaultModel ? (
            <Badge ink={false} size="sm" variant={available ? 'secondary' : 'warning'}>
              {available ? 'Default' : 'Default unavailable'}
            </Badge>
          ) : null}
          {model.manual ? (
            <Badge className="font-normal" ink={false} size="sm" variant="outline">
              Manual
            </Badge>
          ) : null}
          {isTuned ? (
            <Badge className="font-normal" ink={false} size="sm" variant="secondary">
              Tuned
            </Badge>
          ) : null}
        </div>
        {hasSecondaryRow ? (
          <div
            className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-text-tertiary tabular-nums"
            title={formatModelSummary(model)}
          >
            {model.name !== model.modelId ? (
              <span className="max-w-52 truncate font-mono text-[11px]">{model.modelId}</span>
            ) : null}
            {contextWindow ? <span>{formatCompactTokens(contextWindow)} context</span> : null}
            {maxTokens ? <span>{formatCompactTokens(maxTokens)} output</span> : null}
            {temperature !== undefined ? <span>Temp {temperature}</span> : null}
            {pricingHint ? (
              <span
                className="font-mono text-[11px] text-text-secondary"
                title="Input / output USD per 1M tokens"
              >
                {pricingHint}
              </span>
            ) : null}
            {hasCapabilities ? (
              <span className="inline-flex items-center gap-1.5 text-text-secondary">
                {model.capabilities?.reasoning === true ? (
                  <span
                    aria-label="Supports reasoning"
                    className="inline-flex items-center"
                    title="Reasoning"
                  >
                    <BrainIcon aria-hidden="true" className="size-3" />
                  </span>
                ) : null}
                {model.capabilities?.toolCalling === true ? (
                  <span
                    aria-label="Supports tool calling"
                    className="inline-flex items-center"
                    title="Tool calling"
                  >
                    <WrenchIcon aria-hidden="true" className="size-3" />
                  </span>
                ) : null}
                {model.capabilities?.vision === true ? (
                  <span
                    aria-label="Supports vision"
                    className="inline-flex items-center"
                    title="Vision"
                  >
                    <EyeIcon aria-hidden="true" className="size-3" />
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {available && !isDefaultModel ? (
          <Button
            aria-label={`Set ${model.name} as default`}
            className="h-6.5 rounded-md px-2 text-xs text-text-secondary opacity-0 transition-opacity duration-150 group-focus-within/model:opacity-100 group-hover/model:opacity-100 hover:bg-surface-active hover:text-text-primary focus-visible:opacity-100 motion-reduce:transition-none"
            ink={false}
            onClick={(event) => {
              event.stopPropagation()
              onSelectDefault(model.id)
            }}
            size="xs"
            type="button"
            variant="ghost"
          >
            <StarIcon aria-hidden="true" className="size-3" />
            Set default
          </Button>
        ) : null}
        <IconTooltipButton
          className="rounded-lg text-text-tertiary transition-colors group-hover/model:text-text-primary hover:bg-surface-hover hover:text-text-primary"
          data-slot="model-edit-trigger"
          icon={<SlidersHorizontalIcon aria-hidden="true" />}
          ink={false}
          label={`Edit ${model.name}`}
          onClick={(event) => {
            event.stopPropagation()
            onEdit(model, event.currentTarget)
          }}
          size="icon-sm"
          variant="ghost"
        />
        <div onClick={(event) => event.stopPropagation()}>
          <Toggle
            aria-label={`Enable ${model.name}`}
            checked={model.enabled}
            ink={false}
            onCheckedChange={(enabled) => onToggle(model, enabled)}
          />
        </div>
      </div>
    </div>
  )
})

export { ProviderModelRow }
