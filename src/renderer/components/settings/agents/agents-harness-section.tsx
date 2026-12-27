import {
  type CodeModeLoadout,
  EXCLUDABLE_TOOL_NAMES,
  type ExcludableToolName
} from '@mico/protocol'
import { Button, Textarea, Toggle } from '@mico/ui'
import { type AgentSettings, effectiveCodeMode } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'

import { BackgroundModel } from '../background-model'
import {
  type SegmentedOption,
  SettingsNumberInput,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAdvancedDisclosure, SettingsHelpTip, SettingsSectionCard } from '../settings-shell'
import {
  countAdvancedHarnessCustomizations,
  MAX_APPEND_PROMPT_LENGTH,
  PROMPT_PRESET_OPTIONS,
  REVIEWER_EFFORT_OPTIONS
} from './agents-defaults'
import {
  AdvancedSubgroupHeading,
  type HarnessUpdater,
  PhaseThinkingSubgroup,
  VerificationTuningSubgroup
} from './agents-harness-tuning'
import type { PolicyPatch } from './policy-page'
import { useAppendInstructionsDraft } from './use-agents-settings'

const CODE_MODE_OPTIONS = [
  { value: 'off', label: 'Off' },
  { value: 'hybrid', label: 'Hybrid' },
  { value: 'code-only', label: 'Code-only' }
] as const satisfies readonly SegmentedOption<CodeModeLoadout>[]

function CodingHarnessSection({
  value,
  patch,
  saving,
  updateHarness,
  onToggleExcludedTool,
  onResetAdvanced
}: {
  value: AgentSettings
  patch: PolicyPatch
  saving: boolean
  updateHarness: HarnessUpdater
  onToggleExcludedTool: (tool: ExcludableToolName) => void
  onResetAdvanced: () => void
}): React.JSX.Element {
  const { harness } = value
  const loadout = effectiveCodeMode(value)
  const savedMode = CODE_MODE_OPTIONS.find((option) => option.value === value.codeMode)?.label
  const appendState = useAppendInstructionsDraft(value.appendSystemPrompt, saving, patch)

  const editFeedbackId = React.useId()
  const snapshotId = React.useId()
  const verifyId = React.useId()
  const reviewerId = React.useId()
  const reviewDiffId = React.useId()
  const reviewerTimeoutId = React.useId()
  const appendId = React.useId()

  const advancedCount = countAdvancedHarnessCustomizations(value)

  const handleResetAdvanced = (): void => {
    appendState.clearPending()
    onResetAdvanced()
  }

  return (
    <SettingsSectionCard
      anchorId="settings-agents-code-checks"
      contentClassName={settingsRowListClass}
      padded={false}
      title="Code checks"
    >
      <SettingsRow
        help={
          value.toolAccess === 'default'
            ? 'Hybrid offers RunCode alongside standard tools. Code-only routes workspace tools through RunCode. Each tool call still follows your permissions.'
            : savedMode && loadout !== value.codeMode
              ? `${savedMode} will resume when you restore Default tool access.`
              : 'Code Mode requires Default tool access.'
        }
        searchHit="agents-code-mode"
        title="Code Mode"
      >
        <SettingsSegmentedControl
          aria-label="Code Mode"
          disabled={saving || value.toolAccess !== 'default'}
          onValueChange={(codeMode) => void patch({ codeMode })}
          options={CODE_MODE_OPTIONS}
          value={loadout}
        />
      </SettingsRow>
      <SettingsRow
        help="Validate edit targets before retrying failed changes and break repetitive loops."
        htmlFor={editFeedbackId}
        title="Retry failed edits"
      >
        <Toggle
          aria-label="Retry failed edits"
          checked={harness.editFeedback}
          disabled={saving}
          id={editFeedbackId}
          ink={false}
          onCheckedChange={(editFeedback) =>
            updateHarness((current) => ({ ...current, editFeedback }))
          }
        />
      </SettingsRow>
      <SettingsRow
        help="Share the initial project layout and package scripts. Blocked paths are excluded."
        htmlFor={snapshotId}
        title="Include workspace summary"
      >
        <Toggle
          aria-label="Include workspace summary"
          checked={harness.localContextSnapshot}
          disabled={saving}
          id={snapshotId}
          ink={false}
          onCheckedChange={(localContextSnapshot) =>
            updateHarness((current) => ({ ...current, localContextSnapshot }))
          }
        />
      </SettingsRow>
      <SettingsRow
        help="Require fresh test or check results after code edits before completing a turn."
        htmlFor={verifyId}
        searchHit="agents-code-checks"
        title="Verify before finishing"
      >
        <Toggle
          aria-label="Verify before finishing"
          checked={harness.verificationGate.enabled}
          disabled={saving}
          id={verifyId}
          ink={false}
          onCheckedChange={(enabled) =>
            updateHarness((current) => ({
              ...current,
              verificationGate: { ...current.verificationGate, enabled }
            }))
          }
        />
      </SettingsRow>

      <SettingsAdvancedDisclosure
        revealFor={['agents-code-checks', 'agents-phase-thinking', 'agents-system-prompt']}
        customizedCount={advancedCount}
        onReset={handleResetAdvanced}
        resetDisabled={saving}
        resetLabel="Reset advanced"
        title="Advanced"
      >
        <PhaseThinkingSubgroup harness={harness} saving={saving} updateHarness={updateHarness} />

        <VerificationTuningSubgroup
          harness={harness}
          saving={saving}
          updateHarness={updateHarness}
        />

        <AdvancedSubgroupHeading title="Second-pass reviewer" />
        <SettingsRow
          help="Run an independent review of code changes against your request before finishing."
          htmlFor={reviewerId}
          title="Second-pass reviewer"
        >
          <Toggle
            aria-label="Second-pass reviewer"
            checked={harness.specCritic.enabled}
            disabled={saving}
            id={reviewerId}
            ink={false}
            onCheckedChange={(enabled) =>
              updateHarness((current) => ({
                ...current,
                specCritic: { ...current.specCritic, enabled }
              }))
            }
          />
        </SettingsRow>
        {harness.specCritic.enabled ? (
          <>
            <BackgroundModel
              disabled={saving}
              key={harness.specCritic.model}
              onChange={(model) =>
                updateHarness((current) => ({
                  ...current,
                  specCritic: { ...current.specCritic, model }
                }))
              }
              title="Reviewer model"
              tooltip="If the selected model is unavailable, Mico skips the review. Choose Follow conversation model to use the chat model."
              value={harness.specCritic.model}
            />
            <SettingsRow
              title="Reviewer thinking"
              tooltip="Thinking effort used for the second-pass review."
            >
              <SettingsSegmentedControl
                aria-label="Reviewer thinking"
                disabled={saving}
                onValueChange={(thinkingEffort) =>
                  updateHarness((current) => ({
                    ...current,
                    specCritic: { ...current.specCritic, thinkingEffort }
                  }))
                }
                options={REVIEWER_EFFORT_OPTIONS}
                value={
                  harness.specCritic.thinkingEffort === 'medium' ||
                  harness.specCritic.thinkingEffort === 'high'
                    ? harness.specCritic.thinkingEffort
                    : 'low'
                }
              />
            </SettingsRow>
            <SettingsRow
              htmlFor={reviewDiffId}
              title="Review git diff"
              tooltip="Send the git diff instead of raw tool output when git is available."
            >
              <Toggle
                aria-label="Review git diff"
                checked={harness.specCritic.preferDiff}
                disabled={saving}
                id={reviewDiffId}
                ink={false}
                onCheckedChange={(preferDiff) =>
                  updateHarness((current) => ({
                    ...current,
                    specCritic: { ...current.specCritic, preferDiff }
                  }))
                }
              />
            </SettingsRow>
            <SettingsRow
              htmlFor={reviewerTimeoutId}
              title="Reviewer timeout"
              tooltip="Accept the turn automatically if the review exceeds this time (5–120 seconds)."
            >
              <SettingsNumberInput
                aria-label="Reviewer timeout (sec)"
                coarseStep={15}
                disabled={saving}
                id={reviewerTimeoutId}
                max={120}
                min={5}
                onCommit={(next) => {
                  if (next !== null) {
                    return updateHarness((current) => ({
                      ...current,
                      specCritic: { ...current.specCritic, criticTimeoutSeconds: next }
                    }))
                  }
                  return undefined
                }}
                step={5}
                unit="sec"
                value={harness.specCritic.criticTimeoutSeconds}
              />
            </SettingsRow>
          </>
        ) : null}

        <AdvancedSubgroupHeading title="Prompt & turn budgets" />
        <SettingsRow
          help="Base instruction style used on new turns."
          searchHit="agents-system-prompt"
          title="System prompt style"
        >
          <SettingsSegmentedControl
            aria-label="System prompt style"
            disabled={saving}
            onValueChange={(promptPreset) => void patch({ promptPreset })}
            options={PROMPT_PRESET_OPTIONS}
            value={value.promptPreset}
          />
        </SettingsRow>

        <div
          className="space-y-2 px-4"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) void appendState.onCommit()
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <label className="text-[13px] font-medium text-text-primary" htmlFor={appendId}>
                Extra system instructions
              </label>
              <SettingsHelpTip
                content="Appended to the system prompt on every new turn across all workspaces."
                label="About extra system instructions"
              />
            </div>
            {appendState.showAppendCount ? (
              <span
                className={
                  appendState.appendText.length >= MAX_APPEND_PROMPT_LENGTH - 200
                    ? 'text-xs text-warning tabular-nums'
                    : 'text-xs text-text-tertiary tabular-nums'
                }
              >
                {appendState.appendText.length.toLocaleString()} /{' '}
                {MAX_APPEND_PROMPT_LENGTH.toLocaleString()}
              </span>
            ) : null}
          </div>
          <Textarea
            className="min-h-24 text-[13px]"
            disabled={saving}
            id={appendId}
            ink={false}
            maxLength={MAX_APPEND_PROMPT_LENGTH}
            onChange={(event) => appendState.onChangeText(event.target.value)}
            placeholder="Optional instructions appended to every turn…"
            value={appendState.appendText}
          />
          {appendState.appendDirty || appendState.appendNotice ? (
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <span className="text-xs text-success" role="status">
                {appendState.appendNotice ?? ''}
              </span>
              {appendState.appendDirty ? (
                <div className="flex items-center gap-2">
                  <Button
                    disabled={saving}
                    ink={false}
                    onClick={appendState.onDiscard}
                    onMouseDown={(event) => event.preventDefault()}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    Discard
                  </Button>
                  <Button
                    disabled={saving}
                    ink={false}
                    onClick={() => {
                      void appendState.onCommit()
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    Save instructions
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="space-y-2.5 px-4">
          <div className="flex items-center gap-1.5">
            <p className="text-[13px] font-medium text-text-primary">Exclude built-in tools</p>
            <SettingsHelpTip
              content="Remove specific tools from new turns. Excluded tools cannot be called even when permitted."
              label="About excluding built-in tools"
            />
          </div>
          <div aria-label="Exclude built-in tools" className="flex flex-wrap gap-1.5" role="group">
            {EXCLUDABLE_TOOL_NAMES.map((tool) => {
              const excluded = value.excludeTools.includes(tool)
              return (
                <Button
                  aria-pressed={excluded}
                  className={
                    excluded
                      ? 'border-warning/40 bg-warning-surface font-mono text-[11px] text-warning hover:bg-warning-surface/80'
                      : 'font-mono text-[11px] text-text-secondary'
                  }
                  disabled={saving}
                  ink={false}
                  key={tool}
                  onClick={() => onToggleExcludedTool(tool)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {tool}
                </Button>
              )
            })}
          </div>
        </div>
      </SettingsAdvancedDisclosure>
    </SettingsSectionCard>
  )
}

export { CodingHarnessSection }
