import { Toggle } from '@mico/ui'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'

import { SettingsNumberInput, settingsRowListClass } from '../settings-controls'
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
  const customizedCount = RESEARCH_LIMITS.filter(
    ({ key }) => research[key] !== DEFAULT_AGENTS.research[key]
  ).length

  const handleResetDefaults = (): void => {
    void onSave({
      workerTokens: DEFAULT_AGENTS.research.workerTokens,
      consecutiveFailures: DEFAULT_AGENTS.research.consecutiveFailures,
      tasks: DEFAULT_AGENTS.research.tasks,
      steps: DEFAULT_AGENTS.research.steps,
      timeout: DEFAULT_AGENTS.research.timeout
    })
  }

  return (
    <SettingsAdvancedDisclosure
      revealFor={['agents-research']}
      customizedCount={customizedCount}
      onReset={handleResetDefaults}
      resetDisabled={saving}
      resetLabel="Reset worker limits"
      title="Worker limits"
    >
      {RESEARCH_LIMITS.map((spec) => (
        <ResearchLimitRow
          disabled={saving}
          key={spec.key}
          onCommit={(nextValue) => onSave({ [spec.key]: nextValue })}
          spec={spec}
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
  const delegationId = React.useId()
  const sharedContextId = React.useId()
  const taskId = React.useId()

  return (
    <SettingsSectionCard
      anchorId="settings-agents-research"
      contentClassName={settingsRowListClass}
      description="Delegate parallel read-only exploration, verification, or worktree-isolated coding tasks via the unified SpawnAgent engine."
      padded={false}
      title="Subagent delegation"
    >
      <SettingsRow
        help="Allow Mico to spawn specialized workers for parallel investigation, planning, verification, and isolated edits."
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
            help="Allow warm-fork subagents to inherit conversation history and prompt cache. Turn off to force clean isolated context."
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
            help="Enable SpawnAgent across built-in roles (Explorer, Planner, Verifier, Adversary, Coder) with worktree isolation for writable workers and depth-2 delegation. Requires default tool access."
            htmlFor={taskId}
            title="Delegate by role"
          >
            <Toggle
              aria-label="Delegate by role"
              checked={value.delegateTask}
              disabled={saving || value.toolAccess !== 'default'}
              id={taskId}
              ink={false}
              onCheckedChange={(delegateTask) => void patch({ delegateTask })}
            />
          </SettingsRow>
          <ResearchLimitsDisclosure onSave={onChangeResearch} research={research} saving={saving} />
        </>
      ) : null}
    </SettingsSectionCard>
  )
}

export { ResearchWorkersSection }
