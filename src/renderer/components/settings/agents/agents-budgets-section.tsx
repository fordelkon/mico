import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'

import { SettingsNumberInput, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsSectionCard } from '../settings-shell'
import { EXECUTION_LIMITS, type ExecutionLimitKey, type LimitSpec } from './agents-defaults'
import type { PolicyPatch } from './policy-page'

function ExecutionLimitRow({
  spec,
  value,
  disabled,
  onCommit
}: {
  spec: LimitSpec<ExecutionLimitKey>
  value: number
  disabled?: boolean
  onCommit: (nextValue: number) => Promise<boolean>
}): React.JSX.Element {
  const inputId = React.useId()

  return (
    <SettingsRow help={spec.tooltip} htmlFor={inputId} title={spec.label}>
      <SettingsNumberInput
        aria-label={`${spec.label} (${spec.unit})`}
        clearLabel={`Set ${spec.label.toLowerCase()} to unlimited`}
        coarseStep={spec.coarseStep}
        disabled={disabled}
        emptyStartValue={spec.emptyStartValue}
        id={inputId}
        max={spec.max}
        min={spec.min}
        nullable
        onCommit={(next) => onCommit(next ?? 0)}
        placeholder="Unlimited"
        step={spec.step}
        unit={spec.unit}
        value={value === 0 ? null : value}
      />
    </SettingsRow>
  )
}

function TurnBudgetsSection({
  value,
  patch,
  saving
}: {
  value: AgentSettings
  patch: PolicyPatch
  saving: boolean
}): React.JSX.Element {
  return (
    <SettingsSectionCard
      anchorId="settings-agents-budgets"
      contentClassName={settingsRowListClass}
      description="Leave a field empty for no limit. Each new turn starts a fresh budget."
      padded={false}
      title="Turn budgets"
    >
      {EXECUTION_LIMITS.map((spec) => (
        <ExecutionLimitRow
          disabled={saving}
          key={spec.key}
          onCommit={(nextValue) => patch({ [spec.key]: nextValue })}
          spec={spec}
          value={value[spec.key]}
        />
      ))}
    </SettingsSectionCard>
  )
}

export { TurnBudgetsSection }
