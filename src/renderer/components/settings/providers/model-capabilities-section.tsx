import { Button, FieldLabel, TabsContent, Toggle } from '@mico/ui'
import type { ThinkingEffort } from '@shared/data/schemas/provider'
import { ArrowRightIcon, BrainIcon, EyeIcon, RotateCcwIcon, WrenchIcon } from 'lucide-react'
import type * as React from 'react'

import { SettingsNumberField } from '../settings-controls'
import { SettingsHelpTip } from '../settings-shell'
import { snapReasoningEffort, THINKING_EFFORTS } from './model-validation'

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

interface ModelCapabilitiesSectionProps {
  saving: boolean
  customizedCount: number
  capVision?: boolean
  capToolCalling?: boolean
  capReasoning?: boolean
  reasoningLevels?: ThinkingEffort[]
  activeReasoningLevels: readonly ThinkingEffort[]
  missingReasoningLevels: readonly ThinkingEffort[]
  thinkingBudget: string
  onVisionChange: (checked: boolean) => void
  onToolCallingChange: (checked: boolean) => void
  onReasoningChange: (checked: boolean) => void
  onToggleReasoningLevel: (level: ThinkingEffort) => void
  onResetReasoningLevels: () => void
  onThinkingBudgetChange: (next: string) => void
  onResetCapabilities: () => void
}

function ModelCapabilitiesSection({
  saving,
  customizedCount,
  capVision,
  capToolCalling,
  capReasoning,
  reasoningLevels,
  activeReasoningLevels,
  missingReasoningLevels,
  thinkingBudget,
  onVisionChange,
  onToolCallingChange,
  onReasoningChange,
  onToggleReasoningLevel,
  onResetReasoningLevels,
  onThinkingBudgetChange,
  onResetCapabilities
}: ModelCapabilitiesSectionProps): React.JSX.Element {
  return (
    <TabsContent className="space-y-4" value="capabilities">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-xs font-medium text-text-primary">Model capabilities</p>
          <p className="text-[11px] text-text-tertiary">
            Vision and tool calling are catalog labels for filtering. Reasoning settings affect
            requests.
          </p>
        </div>
        {customizedCount > 0 ? (
          <Button
            className="h-6 px-2 text-xs text-text-secondary hover:text-text-primary"
            ink={false}
            onClick={onResetCapabilities}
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
            <EyeIcon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-medium text-text-primary">Vision</span>
                {capVision === undefined ? (
                  <span className="text-[10px] text-text-tertiary">(auto)</span>
                ) : null}
              </div>
              <p className="truncate text-[11px] text-text-tertiary">Image input support</p>
            </div>
          </div>
          <Toggle
            aria-label="Vision capability"
            checked={capVision ?? false}
            ink={false}
            onCheckedChange={onVisionChange}
          />
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg border border-border-hairline bg-surface-well px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <WrenchIcon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-medium text-text-primary">Tool calling</span>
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
            onCheckedChange={onToolCallingChange}
          />
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg border border-border-hairline bg-surface-well px-3 py-2.5 sm:col-span-2">
          <div className="flex min-w-0 items-center gap-2">
            <BrainIcon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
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
                Turn off to hide thinking controls and omit reasoning parameters on the wire.
              </p>
            </div>
          </div>
          <Toggle
            aria-label="Reasoning capability"
            checked={capReasoning !== false}
            ink={false}
            onCheckedChange={onReasoningChange}
          />
        </div>
      </div>

      {capReasoning !== false ? (
        <div className="space-y-4 border-t border-border-hairline pt-3.5">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-primary">Reasoning levels</span>
              {reasoningLevels === undefined ? (
                <span className="text-[11px] text-text-tertiary">(auto)</span>
              ) : (
                <Button
                  className="h-5 px-1.5 text-[11px]"
                  ink={false}
                  onClick={onResetReasoningLevels}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  Reset levels
                </Button>
              )}
            </div>
            <div aria-label="Reasoning levels" className="flex flex-wrap gap-1.5" role="group">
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
                    onClick={() => onToggleReasoningLevel(level)}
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
              Select which effort levels this model accepts. Unselected levels snap to the closest
              supported level.
            </p>

            {missingReasoningLevels.length > 0 ? (
              <div className="space-y-1.5 pt-1">
                <p className="text-[11px] font-medium text-text-secondary">Level snapping</p>
                <div className="divide-y divide-border-hairline rounded-lg border border-border-hairline bg-surface-well">
                  {missingReasoningLevels.map((level) => {
                    const snapped = snapReasoningEffort(level, activeReasoningLevels)
                    return (
                      <div className="flex items-center gap-2 px-3 py-1.5 text-xs" key={level}>
                        <span className="w-16 text-text-tertiary">
                          {REASONING_LEVEL_LABELS[level]}
                        </span>
                        <ArrowRightIcon aria-hidden="true" className="size-3 text-text-tertiary" />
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
                <FieldLabel htmlFor="model-thinking-budget">Thinking budget (tokens)</FieldLabel>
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
                onValueChange={onThinkingBudgetChange}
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
                    onClick={() => onThinkingBudgetChange(String(tokens))}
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
  )
}

export { ModelCapabilitiesSection }
