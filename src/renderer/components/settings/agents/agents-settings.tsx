import type { ThinkingSelection } from '@mico/coding-agent/contracts'
import {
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
  IconTooltipButton,
  Input,
  RadioSelect,
  Textarea,
  Toggle
} from '@mico/ui'
import {
  type AgentSettings,
  AgentSettingsSchema,
  EXCLUDABLE_TOOL_NAMES,
  type ExcludableToolName,
  type HarnessSettings,
  type PromptPresetSetting,
  type ResearchRole
} from '@shared/ipc/schemas/agent-settings'
import { PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'
import { BackgroundModel } from '../background-model'
import {
  type SegmentedOption,
  SettingsNumberInput,
  SettingsSegmentedControl,
  settingsEntityListClass,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsHelpTip,
  SettingsSectionCard
} from '../settings-shell'
import { PolicyPage, type PolicyPatch } from './policy-page'

type Research = AgentSettings['research']
type ExecutionLimitKey = 'maxSteps' | 'maxTools' | 'maxMinutes'
type ResearchLimitKey = 'tasks' | 'steps' | 'timeout' | 'workerTokens' | 'consecutiveFailures'

interface LimitSpec<K extends string> {
  key: K
  label: string
  tooltip: string
  min: number
  max: number
  step: number
  coarseStep?: number
  emptyStartValue?: number
  unit: string
}

const DEFAULT_AGENTS = AgentSettingsSchema.parse({})

const EXECUTION_LIMITS: readonly LimitSpec<ExecutionLimitKey>[] = [
  {
    key: 'maxSteps',
    label: 'Model steps per turn',
    tooltip: 'Stop before the next model request. Up to 500 steps.',
    min: 1,
    max: 500,
    step: 10,
    coarseStep: 50,
    emptyStartValue: 20,
    unit: 'steps'
  },
  {
    key: 'maxTools',
    label: 'Tool calls per turn',
    tooltip: 'Block further calls after this many attempts, including nested reads. Up to 1,000.',
    min: 1,
    max: 1000,
    step: 25,
    coarseStep: 100,
    emptyStartValue: 50,
    unit: 'calls'
  },
  {
    key: 'maxMinutes',
    label: 'Minutes per turn',
    tooltip: 'Finish the current model step and its tools before stopping. Up to 1,440 minutes.',
    min: 1,
    max: 1440,
    step: 5,
    coarseStep: 30,
    emptyStartValue: 15,
    unit: 'min'
  }
]

const RESEARCH_LIMITS: readonly LimitSpec<ResearchLimitKey>[] = [
  {
    key: 'workerTokens',
    label: 'Research token budget',
    tooltip:
      'Stop starting more research after this many reported tokens per turn. Zero uses the runtime default.',
    min: 0,
    max: 2000000,
    step: 1000,
    unit: 'tokens'
  },
  {
    key: 'consecutiveFailures',
    label: 'Consecutive research failures',
    tooltip: 'Stop research after this many consecutive failures. Zero uses the runtime default.',
    min: 0,
    max: 6,
    step: 1,
    unit: 'failures'
  },
  {
    key: 'tasks',
    label: 'Workers per turn',
    tooltip: '1–6 workers in total, with up to three per delegation.',
    min: 1,
    max: 6,
    step: 1,
    unit: 'workers'
  },
  {
    key: 'steps',
    label: 'Steps per worker',
    tooltip: '2–5 steps, including the final report.',
    min: 2,
    max: 5,
    step: 1,
    unit: 'steps'
  },
  {
    key: 'timeout',
    label: 'Seconds per worker',
    tooltip: '5–120 seconds for each assignment.',
    min: 5,
    max: 120,
    step: 5,
    coarseStep: 15,
    unit: 'sec'
  }
]

const PROMPT_PRESET_OPTIONS: readonly SegmentedOption<PromptPresetSetting>[] = [
  { value: 'standard', label: 'Standard' },
  { value: 'frontier', label: 'Frontier' },
  { value: 'minimal', label: 'Minimal' }
]

const EFFORT_OPTIONS: readonly { value: ThinkingSelection; label: string }[] = [
  { value: 'none', label: 'Off' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' }
]

const REVIEWER_EFFORT_OPTIONS: readonly SegmentedOption<ThinkingSelection>[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' }
]

const MAX_INSTRUCTIONS_LENGTH = 2000
const MAX_APPEND_PROMPT_LENGTH = 4000
const MAX_PROFILES = 20
const PROFILES_VISIBLE_CAP = 8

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
  research: Research
  saving: boolean
  onSave: (next: Partial<Research>) => Promise<boolean>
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

function countAdvancedHarnessCustomizations(value: AgentSettings): number {
  const def = DEFAULT_AGENTS
  const gate = value.harness.verificationGate
  const defGate = def.harness.verificationGate
  const rs = value.harness.reasoningSandwich
  const defRs = def.harness.reasoningSandwich
  const sc = value.harness.specCritic
  const defSc = def.harness.specCritic

  let count = 0
  if (rs.enabled !== defRs.enabled) count += 1
  if (rs.planningEffort !== defRs.planningEffort) count += 1
  if (rs.planningSteps !== defRs.planningSteps) count += 1
  if (rs.escalationEffort !== defRs.escalationEffort) count += 1
  if (rs.implementationEffort !== defRs.implementationEffort) count += 1
  if (rs.verificationEffort !== defRs.verificationEffort) count += 1
  if (rs.escalateAfterVerifyFailures !== defRs.escalateAfterVerifyFailures) count += 1
  if (rs.allowBudgetMode !== defRs.allowBudgetMode) count += 1
  if (gate.detectAntiCheat !== defGate.detectAntiCheat) count += 1
  if (gate.maxAntiCheatBlocks !== defGate.maxAntiCheatBlocks) count += 1
  if (gate.verifyCitations !== defGate.verifyCitations) count += 1
  if (gate.requireSpecAudit !== defGate.requireSpecAudit) count += 1
  if (gate.maxUnverifiedNudges !== defGate.maxUnverifiedNudges) count += 1
  if (gate.stallRepeatThreshold !== defGate.stallRepeatThreshold) count += 1
  if (gate.detectOscillation !== defGate.detectOscillation) count += 1
  if (gate.readDriftThreshold !== defGate.readDriftThreshold) count += 1
  if (sc.enabled !== defSc.enabled) count += 1
  if (sc.model !== defSc.model) count += 1
  if (sc.thinkingEffort !== defSc.thinkingEffort) count += 1
  if (sc.preferDiff !== defSc.preferDiff) count += 1
  if (sc.criticTimeoutSeconds !== defSc.criticTimeoutSeconds) count += 1
  if (value.promptPreset !== def.promptPreset) count += 1
  if (value.appendSystemPrompt !== def.appendSystemPrompt) count += 1
  if (value.excludeTools.length > 0) count += 1
  return count
}

function CodingHarnessSection({
  value,
  patch,
  saving
}: {
  value: AgentSettings
  patch: PolicyPatch
  saving: boolean
}): React.JSX.Element {
  const { harness } = value
  const [appendDraft, setAppendDraft] = React.useState<string | null>(null)
  const [appendNotice, setAppendNotice] = React.useState<string | null>(null)
  const pendingAppendRef = React.useRef<string | null>(null)
  const appendText = appendDraft ?? value.appendSystemPrompt
  const appendDirty = appendText.trim() !== value.appendSystemPrompt
  const showAppendCount = appendText.length >= Math.floor(MAX_APPEND_PROMPT_LENGTH * 0.8)

  React.useEffect(() => {
    const trimmed = appendText.trim()
    pendingAppendRef.current =
      appendDirty && trimmed.length <= MAX_APPEND_PROMPT_LENGTH ? trimmed : null
  }, [appendDirty, appendText])

  React.useEffect(() => {
    return () => {
      if (pendingAppendRef.current !== null) {
        void patch({ appendSystemPrompt: pendingAppendRef.current })
      }
    }
  }, [patch])

  const commitAppendInstructions = async (): Promise<void> => {
    if (!appendDirty || saving) return
    const trimmed = appendText.trim()
    if (trimmed.length > MAX_APPEND_PROMPT_LENGTH) return
    pendingAppendRef.current = null
    const ok = await patch({ appendSystemPrompt: trimmed })
    if (ok) {
      setAppendDraft(null)
      setAppendNotice(trimmed ? 'Instructions saved.' : 'Instructions cleared.')
    } else {
      pendingAppendRef.current = trimmed
    }
  }

  const editFeedbackId = React.useId()
  const snapshotId = React.useId()
  const verifyId = React.useId()
  const phaseThinkingId = React.useId()
  const planningStepsId = React.useId()
  const shortcutLimitId = React.useId()
  const escalateId = React.useId()
  const budgetModeId = React.useId()
  const antiCheatId = React.useId()
  const citationsId = React.useId()
  const specAuditId = React.useId()
  const unverifiedRemindersId = React.useId()
  const repeatLimitId = React.useId()
  const oscillationId = React.useId()
  const readLimitId = React.useId()
  const reviewerId = React.useId()
  const reviewDiffId = React.useId()
  const reviewerTimeoutId = React.useId()
  const appendId = React.useId()

  const updateHarness = (
    updater: (current: HarnessSettings) => HarnessSettings
  ): Promise<boolean> => patch((current) => ({ harness: updater(current.harness) }))

  const toggleExcludedTool = (tool: ExcludableToolName): void => {
    void patch((current) => {
      const exists = current.excludeTools.includes(tool)
      const excludeTools = exists
        ? current.excludeTools.filter((item) => item !== tool)
        : [...current.excludeTools, tool]
      return { excludeTools }
    })
  }

  const advancedCount = countAdvancedHarnessCustomizations(value)

  const handleResetAdvanced = (): void => {
    pendingAppendRef.current = null
    setAppendDraft(null)
    setAppendNotice(null)
    void patch((current) => ({
      harness: {
        ...DEFAULT_AGENTS.harness,
        localContextSnapshot: current.harness.localContextSnapshot,
        editFeedback: current.harness.editFeedback,
        verificationGate: {
          ...DEFAULT_AGENTS.harness.verificationGate,
          enabled: current.harness.verificationGate.enabled
        }
      },
      promptPreset: DEFAULT_AGENTS.promptPreset,
      appendSystemPrompt: DEFAULT_AGENTS.appendSystemPrompt,
      excludeTools: []
    }))
  }

  return (
    <SettingsSectionCard
      anchorId="settings-agents-code-checks"
      contentClassName={settingsRowListClass}
      padded={false}
      title="Code checks"
    >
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
        help="Include git status, project layout, and tooling at the start of each turn."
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
        customizedCount={advancedCount}
        onReset={handleResetAdvanced}
        resetDisabled={saving}
        resetLabel="Reset advanced"
        title="Advanced"
      >
        <AdvancedSubgroupHeading first title="Phase thinking" />

        <SettingsRow
          help="Use deeper thinking for planning and verification, and lighter thinking while writing code."
          htmlFor={phaseThinkingId}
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
                min={1}
                max={5}
                step={1}
                onCommit={(planningSteps) =>
                  planningSteps === null
                    ? undefined
                    : updateHarness((current) => ({
                        ...current,
                        reasoningSandwich: { ...current.reasoningSandwich, planningSteps }
                      }))
                }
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
                  options={EFFORT_OPTIONS}
                  onValueChange={(escalationEffort) =>
                    updateHarness((current) => ({
                      ...current,
                      reasoningSandwich: { ...current.reasoningSandwich, escalationEffort }
                    }))
                  }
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

        {harness.verificationGate.enabled ? (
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
                  min={1}
                  max={5}
                  step={1}
                  onCommit={(maxAntiCheatBlocks) =>
                    maxAntiCheatBlocks === null
                      ? undefined
                      : updateHarness((current) => ({
                          ...current,
                          verificationGate: { ...current.verificationGate, maxAntiCheatBlocks }
                        }))
                  }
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
        ) : null}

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
              key={harness.specCritic.model}
              disabled={saving}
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
        <SettingsRow help="Base instruction style used on new turns." title="System prompt style">
          <SettingsSegmentedControl
            aria-label="System prompt style"
            disabled={saving}
            onValueChange={(promptPreset) => void patch({ promptPreset })}
            options={PROMPT_PRESET_OPTIONS}
            value={value.promptPreset}
          />
        </SettingsRow>

        <div className="space-y-2 px-4">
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
            {showAppendCount ? (
              <span
                className={
                  appendText.length >= MAX_APPEND_PROMPT_LENGTH - 200
                    ? 'text-xs text-warning tabular-nums'
                    : 'text-xs text-text-tertiary tabular-nums'
                }
              >
                {appendText.length.toLocaleString()} / {MAX_APPEND_PROMPT_LENGTH.toLocaleString()}
              </span>
            ) : null}
          </div>
          <Textarea
            className="min-h-24 text-[13px]"
            disabled={saving}
            id={appendId}
            ink={false}
            maxLength={MAX_APPEND_PROMPT_LENGTH}
            onBlur={() => {
              void commitAppendInstructions()
            }}
            onChange={(event) => {
              setAppendNotice(null)
              setAppendDraft(event.target.value)
            }}
            placeholder="Optional instructions appended to every turn…"
            value={appendText}
          />
          {appendDirty || appendNotice ? (
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <span className="text-xs text-success" role="status">
                {appendNotice ?? ''}
              </span>
              {appendDirty ? (
                <div className="flex items-center gap-2">
                  <Button
                    disabled={saving}
                    ink={false}
                    onClick={() => {
                      pendingAppendRef.current = null
                      setAppendDraft(null)
                      setAppendNotice(null)
                    }}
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
                      void commitAppendInstructions()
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
                  onClick={() => toggleExcludedTool(tool)}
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

function AgentEditor({
  draft,
  research,
  save,
  close,
  saving,
  error
}: {
  draft: ResearchRole
  research: Research
  save: (next: Partial<Research>) => Promise<boolean>
  close: () => void
  saving: boolean
  error?: string
}): React.JSX.Element {
  const [role, setRole] = React.useState<ResearchRole>(draft)
  const [removing, setRemoving] = React.useState(false)
  const nameId = React.useId()
  const instructionsId = React.useId()

  const exists = research.roles.some((item) => item.id === role.id)
  const trimmedName = role.name.trim()
  const trimmedInstructions = role.instructions.trim()
  const canSave = Boolean(trimmedName && trimmedInstructions)
  const showCharCount = role.instructions.length >= Math.floor(MAX_INSTRUCTIONS_LENGTH * 0.8)
  const remainingChars = MAX_INSTRUCTIONS_LENGTH - role.instructions.length

  const commit = async (): Promise<void> => {
    if (removing) {
      const remaining = research.roles.filter((item) => item.id !== role.id)
      const nextSelected = research.selected === role.id ? null : research.selected
      if (await save({ roles: remaining, selected: nextSelected })) close()
      return
    }

    if (!canSave) return

    const normalized: ResearchRole = {
      id: role.id,
      model: role.model ?? null,
      name: trimmedName,
      instructions: trimmedInstructions
    }

    const nextRoles = exists
      ? research.roles.map((item) => (item.id === normalized.id ? normalized : item))
      : [...research.roles, normalized]

    const nextSelected = exists ? research.selected : normalized.id

    if (await save({ roles: nextRoles, selected: nextSelected })) close()
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !saving) close()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {removing
              ? 'Delete research profile?'
              : exists
                ? 'Edit research profile'
                : 'Add research profile'}
          </DialogTitle>
          <DialogDescription>
            {removing
              ? 'Turns using this profile fall back to Researcher. This cannot be undone.'
              : 'Read-only workers receive these instructions with each assignment.'}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="-mx-(--dialog-p) px-(--dialog-p) py-1">
          {removing ? (
            <SettingsAlert role="note" variant="warning">
              Profile <span className="font-medium text-text-primary">{role.name.trim()}</span> will
              be permanently removed.
            </SettingsAlert>
          ) : (
            <div className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor={nameId}>Name</FieldLabel>
                <Input
                  autoFocus
                  id={nameId}
                  ink={false}
                  maxLength={80}
                  onChange={(event) => setRole({ ...role, name: event.target.value })}
                  placeholder="Code reviewer"
                  value={role.name}
                />
              </Field>

              <BackgroundModel
                key={role.model}
                title="Research model"
                disabled={saving}
                onChange={(model) => setRole({ ...role, model })}
                value={role.model ?? null}
                help="A separate model receives the assignment, project instructions and read results in isolation. If unavailable, the worker stops."
              />

              <Field>
                <div className="flex items-baseline justify-between gap-2">
                  <FieldLabel htmlFor={instructionsId}>Instructions</FieldLabel>
                  {showCharCount ? (
                    <span
                      aria-live="polite"
                      className={
                        remainingChars <= 150
                          ? 'text-xs text-warning tabular-nums'
                          : 'text-xs text-text-tertiary tabular-nums'
                      }
                    >
                      {role.instructions.length.toLocaleString()} /{' '}
                      {MAX_INSTRUCTIONS_LENGTH.toLocaleString()}
                    </span>
                  ) : null}
                </div>
                <Textarea
                  className="min-h-36 text-[13px]"
                  id={instructionsId}
                  ink={false}
                  maxLength={MAX_INSTRUCTIONS_LENGTH}
                  onChange={(event) => setRole({ ...role, instructions: event.target.value })}
                  placeholder="Check for regressions, inspect edge cases, and cite affected files with line numbers."
                  value={role.instructions}
                />
              </Field>
            </div>
          )}
        </DialogBody>

        {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}

        <DialogFooter className="mt-4">
          {exists && !removing ? (
            <Button
              className="mr-auto text-danger hover:bg-danger-surface hover:text-danger"
              disabled={saving}
              ink={false}
              onClick={() => setRemoving(true)}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash2Icon />
              Delete
            </Button>
          ) : null}
          <Button
            disabled={saving}
            ink={false}
            onClick={() => {
              if (removing) {
                setRemoving(false)
              } else {
                close()
              }
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {removing ? 'Back' : 'Cancel'}
          </Button>
          <Button
            disabled={saving || (!removing && !canSave)}
            ink={!removing}
            onClick={() => void commit()}
            size="sm"
            type="button"
            variant={removing ? 'destructive' : 'default'}
          >
            {removing ? 'Delete profile' : exists ? 'Save profile' : 'Create profile'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ProfileRow({
  name,
  description,
  active,
  disabled,
  onSelect,
  onEdit
}: {
  name: string
  description: string
  active: boolean
  disabled?: boolean
  onSelect: () => void
  onEdit?: () => void
}): React.JSX.Element {
  return (
    <div
      className={
        active
          ? 'flex cursor-pointer items-start justify-between gap-3 bg-brand-surface/55 px-4 py-3 transition-[background-color] duration-150 ease-ll-out motion-reduce:transition-none'
          : 'flex cursor-pointer items-start justify-between gap-3 px-4 py-3 transition-[background-color] duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none'
      }
      onClick={(event) => {
        if (disabled) return
        if (event.target instanceof Element && event.target.closest('button')) return
        if (!active) onSelect()
      }}
    >
      <button
        aria-pressed={active}
        className="group/profile-row flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-md text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-60"
        disabled={disabled}
        onClick={() => {
          if (!active) onSelect()
        }}
        type="button"
      >
        <span
          aria-hidden="true"
          className={
            active
              ? 'mt-1 flex size-4 shrink-0 items-center justify-center rounded-full border-2 border-brand'
              : 'mt-1 flex size-4 shrink-0 items-center justify-center rounded-full border border-border-default transition-colors duration-150 ease-ll-out group-hover/profile-row:border-text-tertiary motion-reduce:transition-none'
          }
        >
          {active ? <span className="size-2 rounded-full bg-brand" /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] leading-snug font-medium text-text-primary wrap-anywhere">
            {name}
          </span>
          <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-text-tertiary">
            {description}
          </span>
        </span>
      </button>

      {onEdit ? (
        <div className="flex shrink-0 items-center pt-0.5">
          <IconTooltipButton
            className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={disabled}
            icon={<PencilIcon />}
            ink={false}
            label={`Edit ${name}`}
            onClick={onEdit}
            size="icon-sm"
            tooltip="Edit profile"
          />
        </div>
      ) : null}
    </div>
  )
}

function AgentsSettings(): React.JSX.Element {
  const [editing, setEditing] = React.useState<ResearchRole>()
  const [showAllProfiles, setShowAllProfiles] = React.useState(false)
  const delegationId = React.useId()
  const sharedContextId = React.useId()
  const taskId = React.useId()
  const programId = React.useId()

  return (
    <PolicyPage
      description="Configure research workers, automated code verification, and turn budgets."
      title="Agents"
    >
      {(value, _update, saving, error, patch) => {
        const { research } = value
        const changeResearch = (delta: Partial<Research>): Promise<boolean> =>
          patch((current) => ({ research: { ...current.research, ...delta } }))
        const visibleRoles = showAllProfiles
          ? research.roles
          : research.roles.slice(0, PROFILES_VISIBLE_CAP)
        const hiddenCount = research.roles.length - visibleRoles.length

        return (
          <>
            <SettingsSectionCard
              anchorId="settings-agents-research"
              contentClassName={settingsRowListClass}
              description="Read-only workers use the chat model to investigate workspace questions."
              padded={false}
              title="Research workers"
            >
              <SettingsRow
                help="Allow Mico to send read-only research assignments to parallel workers."
                htmlFor={delegationId}
                title="Enable delegation"
              >
                <Toggle
                  aria-label="Enable delegation"
                  checked={research.enabled}
                  disabled={saving}
                  id={delegationId}
                  ink={false}
                  onCheckedChange={(enabled) => void changeResearch({ enabled })}
                />
              </SettingsRow>
              {research.enabled ? (
                <>
                  <SettingsRow
                    help="Workers inherit conversation history. Turn off to send only the assignment and workspace guidance."
                    htmlFor={sharedContextId}
                    title="Allow shared context"
                  >
                    <Toggle
                      aria-label="Allow shared context"
                      checked={research.allowFork}
                      disabled={saving}
                      id={sharedContextId}
                      ink={false}
                      onCheckedChange={(allowFork) => void changeResearch({ allowFork })}
                    />
                  </SettingsRow>
                  <SettingsRow
                    htmlFor={taskId}
                    title="Delegate by role"
                    help="Allow the chat model to delegate to built-in read-only workers. Requires default tool access."
                  >
                    <Toggle
                      id={taskId}
                      aria-label="Delegate by role"
                      ink={false}
                      checked={value.delegateTask}
                      disabled={saving || value.toolAccess !== 'default'}
                      onCheckedChange={(delegateTask) => void patch({ delegateTask })}
                    />
                  </SettingsRow>
                  <ResearchLimitsDisclosure
                    onSave={changeResearch}
                    research={research}
                    saving={saving}
                  />
                </>
              ) : null}
            </SettingsSectionCard>

            <SettingsSectionCard
              title="Sandboxed programs"
              padded={false}
              contentClassName={settingsRowListClass}
            >
              <SettingsRow
                htmlFor={programId}
                title="Run JavaScript in QuickJS"
                help="Enable RunCodeProgram with the restricted tool bridge and execution limits. Requires default tool access."
              >
                <Toggle
                  id={programId}
                  aria-label="Run JavaScript in QuickJS"
                  ink={false}
                  checked={value.codeMode}
                  disabled={saving || value.toolAccess !== 'default'}
                  onCheckedChange={(codeMode) => void patch({ codeMode })}
                />
              </SettingsRow>
            </SettingsSectionCard>
            {research.enabled ? (
              <SettingsSectionCard
                action={
                  <Button
                    disabled={saving || research.roles.length >= MAX_PROFILES}
                    ink={false}
                    onClick={() =>
                      setEditing({ id: crypto.randomUUID(), name: '', instructions: '' })
                    }
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon />
                    Add profile
                  </Button>
                }
                anchorId="settings-agents-profiles"
                contentClassName={settingsEntityListClass}
                description="Choose a model and instructions for read-only workers. Up to 20 custom profiles."
                padded={false}
                title="Research profiles"
              >
                <ProfileRow
                  active={research.selected === null}
                  description="Default read-only workspace investigator using the conversation model."
                  disabled={saving}
                  name="Researcher"
                  onSelect={() => void changeResearch({ selected: null })}
                />
                {visibleRoles.map((role) => (
                  <ProfileRow
                    active={research.selected === role.id}
                    description={role.instructions}
                    disabled={saving}
                    key={role.id}
                    name={role.name}
                    onEdit={() => setEditing(role)}
                    onSelect={() => void changeResearch({ selected: role.id })}
                  />
                ))}
                {research.roles.length > PROFILES_VISIBLE_CAP ? (
                  <div className="flex justify-center px-4 py-2">
                    <Button
                      ink={false}
                      onClick={() => setShowAllProfiles((prev) => !prev)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {showAllProfiles ? 'Show less' : `Show more (${hiddenCount})`}
                    </Button>
                  </div>
                ) : null}
              </SettingsSectionCard>
            ) : null}

            <CodingHarnessSection patch={patch} saving={saving} value={value} />

            <TurnBudgetsSection patch={patch} saving={saving} value={value} />

            {editing ? (
              <AgentEditor
                close={() => setEditing(undefined)}
                draft={editing}
                error={error}
                key={editing.id}
                research={research}
                save={changeResearch}
                saving={saving}
              />
            ) : null}
          </>
        )
      }}
    </PolicyPage>
  )
}

export { AgentsSettings }
