import { RadioSelect, Toggle } from '@mico/ui'
import type { HarnessSettings } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'

import { SettingsNumberInput } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { EFFORT_OPTIONS } from './agents-defaults'

type HarnessUpdater = (updater: (current: HarnessSettings) => HarnessSettings) => Promise<boolean>

function AdvancedSubgroupHeading({
  title,
  first = false
}: {
  title: string
  first?: boolean
}): React.JSX.Element {
  return (
    <div
      aria-level={4}
      className={
        first
          ? 'px-4 pt-0.5 text-[11px] font-semibold tracking-eyebrow uppercase text-text-tertiary'
          : 'border-t border-border-hairline px-4 pt-4 text-[11px] font-semibold tracking-eyebrow uppercase text-text-tertiary'
      }
      role="heading"
    >
      {title}
    </div>
  )
}

function PhaseThinkingSubgroup({
  harness,
  saving,
  updateHarness
}: {
  harness: HarnessSettings
  saving: boolean
  updateHarness: HarnessUpdater
}): React.JSX.Element {
  const phaseThinkingId = React.useId()
  const planningStepsId = React.useId()
  const escalateId = React.useId()
  const budgetModeId = React.useId()

  return (
    <>
      <AdvancedSubgroupHeading first title="Phase thinking" />

      <SettingsRow
        help="Use deeper thinking for planning and verification, and lighter thinking while writing code."
        htmlFor={phaseThinkingId}
        searchHit="agents-phase-thinking"
        title="Adjust thinking by phase"
      >
        <Toggle
          aria-label="Adjust thinking by phase"
          checked={harness.reasoningSandwich.enabled}
          disabled={saving}
          id={phaseThinkingId}
          ink={false}
          onCheckedChange={(enabled) =>
            updateHarness((current) => ({
              ...current,
              reasoningSandwich: { ...current.reasoningSandwich, enabled }
            }))
          }
        />
      </SettingsRow>

      {harness.reasoningSandwich.enabled ? (
        <>
          <SettingsRow title="Planning effort" tooltip="Thinking effort during initial planning.">
            <RadioSelect
              align="end"
              aria-label="Planning effort"
              disabled={saving}
              ink={false}
              onValueChange={(planningEffort) =>
                updateHarness((current) => ({
                  ...current,
                  reasoningSandwich: { ...current.reasoningSandwich, planningEffort }
                }))
              }
              options={EFFORT_OPTIONS}
              value={harness.reasoningSandwich.planningEffort}
            />
          </SettingsRow>
          <SettingsRow
            htmlFor={planningStepsId}
            title="Planning steps"
            tooltip="Use planning effort for the first 1–5 model steps."
          >
            <SettingsNumberInput
              aria-label="Planning steps"
              disabled={saving}
              id={planningStepsId}
              max={5}
              min={1}
              onCommit={(planningSteps) =>
                planningSteps === null
                  ? undefined
                  : updateHarness((current) => ({
                      ...current,
                      reasoningSandwich: { ...current.reasoningSandwich, planningSteps }
                    }))
              }
              step={1}
              value={harness.reasoningSandwich.planningSteps}
            />
          </SettingsRow>
          <SettingsRow
            title="Implementation effort"
            tooltip="Thinking effort while writing code and applying edits."
          >
            <RadioSelect
              align="end"
              aria-label="Implementation effort"
              disabled={saving}
              ink={false}
              onValueChange={(implementationEffort) =>
                updateHarness((current) => ({
                  ...current,
                  reasoningSandwich: { ...current.reasoningSandwich, implementationEffort }
                }))
              }
              options={EFFORT_OPTIONS}
              value={harness.reasoningSandwich.implementationEffort}
            />
          </SettingsRow>
          <SettingsRow
            title="Verification effort"
            tooltip="Thinking effort when verifying results before finishing."
          >
            <RadioSelect
              align="end"
              aria-label="Verification effort"
              disabled={saving}
              ink={false}
              onValueChange={(verificationEffort) =>
                updateHarness((current) => ({
                  ...current,
                  reasoningSandwich: { ...current.reasoningSandwich, verificationEffort }
                }))
              }
              options={EFFORT_OPTIONS}
              value={harness.reasoningSandwich.verificationEffort}
            />
          </SettingsRow>
          <SettingsRow
            htmlFor={escalateId}
            title="Step up after failed checks"
            tooltip="Raise implementation effort after this many failed checks. Leave empty to turn off."
          >
            <SettingsNumberInput
              aria-label="Step up after failed checks"
              clearLabel="Turn off step up after failed checks"
              disabled={saving}
              emptyStartValue={1}
              id={escalateId}
              max={5}
              min={1}
              nullable
              onCommit={(next) =>
                updateHarness((current) => ({
                  ...current,
                  reasoningSandwich: {
                    ...current.reasoningSandwich,
                    escalateAfterVerifyFailures: next ?? 0
                  }
                }))
              }
              placeholder="Off"
              unit="fails"
              value={
                harness.reasoningSandwich.escalateAfterVerifyFailures === 0
                  ? null
                  : harness.reasoningSandwich.escalateAfterVerifyFailures
              }
            />
          </SettingsRow>
          {harness.reasoningSandwich.escalateAfterVerifyFailures > 0 ? (
            <SettingsRow title="Effort after failed checks">
              <RadioSelect
                align="end"
                aria-label="Effort after failed checks"
                disabled={saving}
                ink={false}
                onValueChange={(escalationEffort) =>
                  updateHarness((current) => ({
                    ...current,
                    reasoningSandwich: { ...current.reasoningSandwich, escalationEffort }
                  }))
                }
                options={EFFORT_OPTIONS}
                value={harness.reasoningSandwich.escalationEffort}
              />
            </SettingsRow>
          ) : null}
          <SettingsRow
            htmlFor={budgetModeId}
            title="Apply to token-budget models"
            tooltip="Also vary thinking on models that use token budgets instead of effort levels."
          >
            <Toggle
              aria-label="Apply to token-budget models"
              checked={harness.reasoningSandwich.allowBudgetMode}
              disabled={saving}
              id={budgetModeId}
              ink={false}
              onCheckedChange={(allowBudgetMode) =>
                updateHarness((current) => ({
                  ...current,
                  reasoningSandwich: { ...current.reasoningSandwich, allowBudgetMode }
                }))
              }
            />
          </SettingsRow>
        </>
      ) : null}
    </>
  )
}

function VerificationTuningSubgroup({
  harness,
  saving,
  updateHarness
}: {
  harness: HarnessSettings
  saving: boolean
  updateHarness: HarnessUpdater
}): React.JSX.Element | null {
  const antiCheatId = React.useId()
  const shortcutLimitId = React.useId()
  const citationsId = React.useId()
  const specAuditId = React.useId()
  const unverifiedRemindersId = React.useId()
  const repeatLimitId = React.useId()
  const oscillationId = React.useId()
  const readLimitId = React.useId()

  if (!harness.verificationGate.enabled) return null

  return (
    <>
      <AdvancedSubgroupHeading title="Verification tuning" />
      <SettingsRow
        help="Block edits that skip tests, silence assertions, or weaken lint checks."
        htmlFor={antiCheatId}
        title="Block test shortcuts"
      >
        <Toggle
          aria-label="Block test shortcuts"
          checked={harness.verificationGate.detectAntiCheat}
          disabled={saving}
          id={antiCheatId}
          ink={false}
          onCheckedChange={(detectAntiCheat) =>
            updateHarness((current) => ({
              ...current,
              verificationGate: { ...current.verificationGate, detectAntiCheat }
            }))
          }
        />
      </SettingsRow>
      {harness.verificationGate.detectAntiCheat ? (
        <SettingsRow
          htmlFor={shortcutLimitId}
          title="Test shortcut block limit"
          tooltip="How many times to ask for corrections when a check is weakened or skipped (1–5)."
        >
          <SettingsNumberInput
            aria-label="Test shortcut block limit"
            disabled={saving}
            id={shortcutLimitId}
            max={5}
            min={1}
            onCommit={(maxAntiCheatBlocks) =>
              maxAntiCheatBlocks === null
                ? undefined
                : updateHarness((current) => ({
                    ...current,
                    verificationGate: { ...current.verificationGate, maxAntiCheatBlocks }
                  }))
            }
            step={1}
            value={harness.verificationGate.maxAntiCheatBlocks}
          />
        </SettingsRow>
      ) : null}
      <SettingsRow
        htmlFor={citationsId}
        title="Check cited file paths"
        tooltip="Confirm that cited file paths and line numbers exist before finishing."
      >
        <Toggle
          aria-label="Check cited file paths"
          checked={harness.verificationGate.verifyCitations}
          disabled={saving}
          id={citationsId}
          ink={false}
          onCheckedChange={(verifyCitations) =>
            updateHarness((current) => ({
              ...current,
              verificationGate: { ...current.verificationGate, verifyCitations }
            }))
          }
        />
      </SettingsRow>
      <SettingsRow
        htmlFor={specAuditId}
        title="Review against request"
        tooltip="Prompt the agent to check its final changes against your original request."
      >
        <Toggle
          aria-label="Review against request"
          checked={harness.verificationGate.requireSpecAudit}
          disabled={saving}
          id={specAuditId}
          ink={false}
          onCheckedChange={(requireSpecAudit) =>
            updateHarness((current) => ({
              ...current,
              verificationGate: { ...current.verificationGate, requireSpecAudit }
            }))
          }
        />
      </SettingsRow>
      <SettingsRow
        htmlFor={unverifiedRemindersId}
        title="Unverified check reminders"
        tooltip="Maximum follow-up reminders when edits finish without a check pass (1–5). Leave empty to turn off."
      >
        <SettingsNumberInput
          aria-label="Unverified check reminders"
          clearLabel="Turn off unverified check reminders"
          disabled={saving}
          emptyStartValue={1}
          id={unverifiedRemindersId}
          max={5}
          min={1}
          nullable
          onCommit={(next) =>
            updateHarness((current) => ({
              ...current,
              verificationGate: {
                ...current.verificationGate,
                maxUnverifiedNudges: next ?? 0
              }
            }))
          }
          placeholder="Off"
          unit="times"
          value={
            harness.verificationGate.maxUnverifiedNudges === 0
              ? null
              : harness.verificationGate.maxUnverifiedNudges
          }
        />
      </SettingsRow>
      <SettingsRow
        htmlFor={repeatLimitId}
        title="Repeated failure limit"
        tooltip="Intervene when the same failing tool call repeats this many times (1–10). Leave empty to turn off."
      >
        <SettingsNumberInput
          aria-label="Repeated failure limit"
          clearLabel="Turn off repeated failure limit"
          disabled={saving}
          emptyStartValue={3}
          id={repeatLimitId}
          max={10}
          min={1}
          nullable
          onCommit={(next) =>
            updateHarness((current) => ({
              ...current,
              verificationGate: {
                ...current.verificationGate,
                stallRepeatThreshold: next ?? 0
              }
            }))
          }
          placeholder="Off"
          unit="repeats"
          value={
            harness.verificationGate.stallRepeatThreshold === 0
              ? null
              : harness.verificationGate.stallRepeatThreshold
          }
        />
      </SettingsRow>
      <SettingsRow
        htmlFor={oscillationId}
        title="Catch back-and-forth edits"
        tooltip="Detect repeated revert edits on the same file and steer out of the loop."
      >
        <Toggle
          aria-label="Catch back-and-forth edits"
          checked={harness.verificationGate.detectOscillation}
          disabled={saving}
          id={oscillationId}
          ink={false}
          onCheckedChange={(detectOscillation) =>
            updateHarness((current) => ({
              ...current,
              verificationGate: { ...current.verificationGate, detectOscillation }
            }))
          }
        />
      </SettingsRow>
      <SettingsRow
        htmlFor={readLimitId}
        title="Consecutive read limit"
        tooltip="Intervene after this many read-only calls without progress (1–30). Leave empty to turn off."
      >
        <SettingsNumberInput
          aria-label="Consecutive read limit"
          clearLabel="Turn off consecutive read limit"
          disabled={saving}
          emptyStartValue={10}
          id={readLimitId}
          max={30}
          min={1}
          nullable
          onCommit={(next) =>
            updateHarness((current) => ({
              ...current,
              verificationGate: {
                ...current.verificationGate,
                readDriftThreshold: next ?? 0
              }
            }))
          }
          placeholder="Off"
          unit="reads"
          value={
            harness.verificationGate.readDriftThreshold === 0
              ? null
              : harness.verificationGate.readDriftThreshold
          }
        />
      </SettingsRow>
    </>
  )
}

export {
  AdvancedSubgroupHeading,
  type HarnessUpdater,
  PhaseThinkingSubgroup,
  VerificationTuningSubgroup
}
