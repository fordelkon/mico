import { DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS } from '@mico/protocol'
import { Button, Toggle } from '@mico/ui'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'

import { SettingsNumberInput, settingsRowListClass } from '../settings-controls'
import { useSettingsNavigation } from '../settings-main'
import { SettingsRow } from '../settings-row'
import { SettingsAdvancedDisclosure, SettingsSectionCard } from '../settings-shell'
import {
  DEFAULT_AGENTS,
  type LimitSpec,
  RESEARCH_LIMITS,
  type ResearchLimitKey,
  type ResearchSettings
} from './agents-defaults'
import type { PolicyPatch } from './policy-page'

function ResearchLimitRow({
  spec,
  value,
  disabled,
  onCommit
}: {
  spec: LimitSpec<ResearchLimitKey>
  value: number
  disabled?: boolean
  onCommit: (nextValue: number) => Promise<boolean>
}): React.JSX.Element {
  const inputId = React.useId()

  return (
    <SettingsRow help={spec.tooltip} htmlFor={inputId} title={spec.label}>
      <SettingsNumberInput
        aria-label={`${spec.label} (${spec.unit})`}
        coarseStep={spec.coarseStep}
        disabled={disabled}
        id={inputId}
        max={spec.max}
        min={spec.min}
        onCommit={(next) => {
          if (next !== null) return onCommit(next)
          return undefined
        }}
        step={spec.step}
        unit={spec.unit}
        value={value}
      />
    </SettingsRow>
  )
}

function ResearchLimitsDisclosure({
  research,
  saving,
  onSave
}: {
  research: ResearchSettings
  saving: boolean
  onSave: (next: Partial<ResearchSettings>) => Promise<boolean>
}): React.JSX.Element {
  const startsId = React.useId()
  const coderStepsId = React.useId()
  const defaults = DEFAULT_AGENTS.research
  const customizedCount =
    RESEARCH_LIMITS.filter(({ key }) => research[key] !== defaults[key]).length +
    Number(research.tasks !== defaults.tasks) +
    Number(research.limitWorkerStarts !== defaults.limitWorkerStarts) +
    Number(research.limitCoderSteps !== defaults.limitCoderSteps)
  const stepScope = research.limitCoderSteps ? 'per worker' : 'for read-only workers'
  const startLimit = research.limitWorkerStarts
    ? `${research.tasks} ${research.tasks === 1 ? 'start' : 'starts'} per turn`
    : 'No per-turn cap on starts'

  const handleResetDefaults = (): void => {
    void onSave({
      workerTokens: defaults.workerTokens,
      consecutiveFailures: defaults.consecutiveFailures,
      limitWorkerStarts: defaults.limitWorkerStarts,
      tasks: defaults.tasks,
      limitCoderSteps: defaults.limitCoderSteps,
      steps: defaults.steps,
      timeout: defaults.timeout
    })
  }

  return (
    <SettingsAdvancedDisclosure
      revealFor={['agents-research']}
      customizedCount={customizedCount}
      onReset={handleResetDefaults}
      resetDisabled={saving}
      resetLabel="Reset worker limits"
      summary={`${startLimit} · Up to ${research.steps} steps ${stepScope} · ${research.timeout}s active time`}
      title="Worker limits"
    >
      <SettingsRow
        title="Limit worker starts per turn"
        htmlFor={startsId}
        help={`Up to ${DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS} workers can run at once. Turn this on to cap total starts and resumes, including nested workers.`}
      >
        {research.limitWorkerStarts && (
          <SettingsNumberInput
            aria-label="Starts per turn"
            disabled={saving}
            min={1}
            max={500}
            invalidMessage="Enter 1 to 500 starts."
            coarseStep={10}
            step={1}
            unit="starts"
            value={research.tasks}
            onCommit={(tasks) => (tasks === null ? undefined : onSave({ tasks }))}
          />
        )}
        <Toggle
          aria-label="Limit worker starts per turn"
          checked={research.limitWorkerStarts}
          disabled={saving}
          id={startsId}
          ink={false}
          onCheckedChange={(limitWorkerStarts) => void onSave({ limitWorkerStarts })}
        />
      </SettingsRow>
      <SettingsRow
        title="Limit Coder steps and tool calls"
        htmlFor={coderStepsId}
        help="Turn on to apply the worker step limit and Coder’s tool call limit. Active time, token budgets and limits set for individual assignments always apply."
      >
        <Toggle
          aria-label="Limit Coder steps and tool calls"
          checked={research.limitCoderSteps}
          disabled={saving}
          id={coderStepsId}
          ink={false}
          onCheckedChange={(limitCoderSteps) => void onSave({ limitCoderSteps })}
        />
      </SettingsRow>
      {RESEARCH_LIMITS.map((spec) => (
        <ResearchLimitRow
          disabled={saving}
          key={spec.key}
          onCommit={(nextValue) => onSave({ [spec.key]: nextValue })}
          spec={
            spec.key === 'steps' && !research.limitCoderSteps
              ? { ...spec, label: 'Steps per read-only worker' }
              : spec
          }
          value={research[spec.key]}
        />
      ))}
    </SettingsAdvancedDisclosure>
  )
}

function ResearchWorkersSection({
  value,
  saving,
  patch,
  onChangeResearch
}: {
  value: AgentSettings
  saving: boolean
  patch: PolicyPatch
  onChangeResearch: (delta: Partial<ResearchSettings>) => Promise<boolean>
}): React.JSX.Element {
  const { research } = value
  const navigate = useSettingsNavigation()
  const restricted = value.toolAccess !== 'default'
  const delegationId = React.useId()
  const sharedContextId = React.useId()
  const taskId = React.useId()

  return (
    <SettingsSectionCard
      action={
        restricted && navigate ? (
          <Button
            ink={false}
            onClick={() => navigate('chat')}
            size="xs"
            type="button"
            variant="ghost"
          >
            Chat settings
          </Button>
        ) : undefined
      }
      anchorId="settings-agents-research"
      contentClassName={settingsRowListClass}
      description="Workers can investigate, verify results, or edit code in separate worktrees."
      padded={false}
      title="Subagent delegation"
    >
      <SettingsRow
        help={
          restricted
            ? research.enabled
              ? 'Delegation is paused. Set Available tools to Default in Chat settings to resume it.'
              : 'Delegation requires Default tool access in Chat settings.'
            : 'Let Mico assign tasks to workers. Each worker uses model tokens.'
        }
        htmlFor={delegationId}
        title="Enable delegation"
      >
        <Toggle
          aria-label="Enable delegation"
          data-settings-fallback={research.enabled ? undefined : 'agents-profiles'}
          checked={research.enabled}
          disabled={saving}
          id={delegationId}
          ink={false}
          onCheckedChange={(enabled) => void onChangeResearch({ enabled })}
        />
      </SettingsRow>
      {research.enabled ? (
        <>
          <SettingsRow
            help="Workers can reuse chat history and cached prompts. Turn off to start each worker with a fresh context."
            htmlFor={sharedContextId}
            title="Allow shared context"
          >
            <Toggle
              aria-label="Allow shared context"
              checked={research.allowFork}
              disabled={saving}
              id={sharedContextId}
              ink={false}
              onCheckedChange={(allowFork) => void onChangeResearch({ allowFork })}
            />
          </SettingsRow>
          <SettingsRow
            help="Let Mico decide when to delegate. Turn off to delegate only on request. Set approvals separately in Permissions."
            htmlFor={taskId}
            title="Automatic delegation"
          >
            <Toggle
              aria-label="Automatic delegation"
              checked={value.delegateTask}
              disabled={saving || restricted}
              id={taskId}
              ink={false}
              onCheckedChange={(delegateTask) => void patch({ delegateTask })}
            />
          </SettingsRow>
          {research.steps === 5 && research.timeout === 120 && (
            <SettingsRow
              title="Longer assignments"
              description={`Raise active time to ${DEFAULT_AGENTS.research.timeout}s and the step limit to ${DEFAULT_AGENTS.research.steps} for ${research.limitCoderSteps ? 'all workers' : 'read-only workers'}. Workers may use more tokens.`}
            >
              <Button
                disabled={saving}
                ink={false}
                size="sm"
                type="button"
                variant="outline"
                onClick={() =>
                  void onChangeResearch({
                    steps: DEFAULT_AGENTS.research.steps,
                    timeout: DEFAULT_AGENTS.research.timeout
                  })
                }
              >
                Use longer limits
              </Button>
            </SettingsRow>
          )}
          <ResearchLimitsDisclosure onSave={onChangeResearch} research={research} saving={saving} />
        </>
      ) : null}
    </SettingsSectionCard>
  )
}

export { ResearchWorkersSection }
