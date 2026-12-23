import type { ThinkingSelection } from '@mico/coding-agent/contracts'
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
  Field,
  FieldDescription,
  FieldLabel,
  IconTooltipButton,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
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
import {
  BotIcon,
  CheckIcon,
  GaugeIcon,
  PencilIcon,
  PlusIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TelescopeIcon,
  Trash2Icon
} from 'lucide-react'
import * as React from 'react'
import { BackgroundModel } from '../background-model'
import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAdvancedDisclosure, SettingsAlert, SettingsSectionCard } from '../settings-shell'
import { PolicyPage, type PolicyPatch } from './policy-page'

type Research = AgentSettings['research']
type ExecutionLimitKey = 'maxSteps' | 'maxTools' | 'maxMinutes'
type ResearchLimitKey = 'tasks' | 'steps' | 'timeout'

interface LimitSpec<K extends string> {
  key: K
  label: string
  hint: string
  min: number
  max: number
  unit: string
  allowUnlimited?: boolean
}

const DEFAULT_AGENTS = AgentSettingsSchema.parse({})

const EXECUTION_LIMITS: readonly LimitSpec<ExecutionLimitKey>[] = [
  {
    key: 'maxSteps',
    label: 'Model steps per turn',
    hint: 'Stop before the next model request. Up to 500 steps.',
    min: 0,
    max: 500,
    unit: 'steps',
    allowUnlimited: true
  },
  {
    key: 'maxTools',
    label: 'Tool calls per turn',
    hint: 'Block further calls after this many attempts, including nested reads. Up to 1,000.',
    min: 0,
    max: 1000,
    unit: 'calls',
    allowUnlimited: true
  },
  {
    key: 'maxMinutes',
    label: 'Minutes per turn',
    hint: 'Finish the current model step and its tools before stopping. Up to 1,440 minutes.',
    min: 0,
    max: 1440,
    unit: 'min',
    allowUnlimited: true
  }
]

const RESEARCH_LIMITS: readonly LimitSpec<ResearchLimitKey>[] = [
  {
    key: 'tasks',
    label: 'Workers per turn',
    hint: '1–6 in total, with up to three per delegation.',
    min: 1,
    max: 6,
    unit: 'workers'
  },
  {
    key: 'steps',
    label: 'Steps per worker',
    hint: '2–5 steps, including the final report.',
    min: 2,
    max: 5,
    unit: 'steps'
  },
  {
    key: 'timeout',
    label: 'Seconds per worker',
    hint: '5–120 seconds for each assignment.',
    min: 5,
    max: 120,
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

const CRITIC_EFFORT_OPTIONS: readonly SegmentedOption<ThinkingSelection>[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' }
]

const MAX_INSTRUCTIONS_LENGTH = 2000
const MAX_APPEND_PROMPT_LENGTH = 4000
const MAX_PROFILES = 20

function parseLimitInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return null
  return num
}

function LimitRow<K extends string>({
  spec,
  rawValue,
  invalid,
  disabled,
  onChange
}: {
  spec: LimitSpec<K>
  rawValue: string
  invalid: boolean
  disabled?: boolean
  onChange: (nextValue: string) => void
}): React.JSX.Element {
  const inputId = React.useId()
  const parsed = parseLimitInt(rawValue, spec.min, spec.max)
  const isUnlimited = Boolean(spec.allowUnlimited && parsed === 0)

  return (
    <SettingsRow
      badge={
        isUnlimited ? (
          <Badge ink={false} size="sm" variant="secondary">
            Unlimited
          </Badge>
        ) : undefined
      }
      help={spec.hint}
      htmlFor={inputId}
      title={spec.label}
    >
      <InputGroup aria-invalid={invalid || undefined} className="w-36" ink={false}>
        <InputGroupInput
          aria-invalid={invalid || undefined}
          aria-label={`${spec.label} (${spec.unit})`}
          className="text-right font-mono text-xs tabular-nums"
          disabled={disabled}
          id={inputId}
          inputMode="numeric"
          max={spec.max}
          min={spec.min}
          onChange={(event) => onChange(event.target.value)}
          required
          step={1}
          type="number"
          value={rawValue}
        />
        <InputGroupAddon
          align="inline-end"
          className="font-mono text-[11px] font-normal text-text-tertiary"
        >
          {spec.unit}
        </InputGroupAddon>
      </InputGroup>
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
  const saved = {
    tasks: String(research.tasks),
    steps: String(research.steps),
    timeout: String(research.timeout)
  }
  const [draft, setDraft] = React.useState<Record<ResearchLimitKey, string> | null>(null)
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null)
  const current = draft ?? saved

  const parsedMap = {
    tasks: parseLimitInt(current.tasks, 1, 6),
    steps: parseLimitInt(current.steps, 2, 5),
    timeout: parseLimitInt(current.timeout, 5, 120)
  }

  const invalidSpec = RESEARCH_LIMITS.find((spec) => parsedMap[spec.key] === null)
  const isDirty = RESEARCH_LIMITS.some((spec) => {
    const parsed = parsedMap[spec.key]
    if (parsed === null) return current[spec.key] !== saved[spec.key]
    return String(parsed) !== saved[spec.key]
  })

  const customizedCount =
    (research.tasks !== DEFAULT_AGENTS.research.tasks ? 1 : 0) +
    (research.steps !== DEFAULT_AGENTS.research.steps ? 1 : 0) +
    (research.timeout !== DEFAULT_AGENTS.research.timeout ? 1 : 0)

  const handleFieldChange = (key: ResearchLimitKey, nextValue: string): void => {
    setStatusMessage(null)
    setDraft((prev) => ({ ...(prev ?? saved), [key]: nextValue }))
  }

  const handleSave = async (): Promise<void> => {
    if (parsedMap.tasks === null || parsedMap.steps === null || parsedMap.timeout === null) return
    if (
      await onSave({
        tasks: parsedMap.tasks,
        steps: parsedMap.steps,
        timeout: parsedMap.timeout
      })
    ) {
      setDraft(null)
      setStatusMessage('Worker limits saved.')
    }
  }

  const handleResetDefaults = (): void => {
    setDraft(null)
    setStatusMessage(null)
    void onSave({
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
      summary="6 workers · 5 steps · 120s"
      title="Worker limits"
    >
      {RESEARCH_LIMITS.map((spec) => (
        <LimitRow
          disabled={!research.enabled}
          invalid={parsedMap[spec.key] === null}
          key={spec.key}
          onChange={(nextValue) => handleFieldChange(spec.key, nextValue)}
          rawValue={current[spec.key]}
          spec={spec}
        />
      ))}
      {isDirty || invalidSpec || statusMessage ? (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            {invalidSpec ? (
              <p className="text-xs text-danger" role="alert">
                {invalidSpec.label} must be between {invalidSpec.min} and {invalidSpec.max}.
              </p>
            ) : statusMessage ? (
              <p className="text-xs text-success" role="status">
                {statusMessage}
              </p>
            ) : null}
          </div>
          {isDirty ? (
            <div className="flex shrink-0 items-center gap-2">
              <Button
                disabled={saving}
                ink={false}
                onClick={() => {
                  setDraft(null)
                  setStatusMessage(null)
                }}
                size="xs"
                type="button"
                variant="ghost"
              >
                Discard
              </Button>
              <Button
                disabled={saving || Boolean(invalidSpec)}
                ink={false}
                onClick={() => void handleSave()}
                size="xs"
                type="button"
                variant="outline"
              >
                Save worker limits
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </SettingsAdvancedDisclosure>
  )
}

function TurnBudgetsForm({
  value,
  patch,
  saving
}: {
  value: AgentSettings
  patch: PolicyPatch
  saving: boolean
}): React.JSX.Element {
  const saved = {
    maxSteps: String(value.maxSteps),
    maxTools: String(value.maxTools),
    maxMinutes: String(value.maxMinutes)
  }
  const [draft, setDraft] = React.useState<Record<ExecutionLimitKey, string> | null>(null)
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null)

  const current = draft ?? saved

  const parsedMap = {
    maxSteps: parseLimitInt(current.maxSteps, 0, 500),
    maxTools: parseLimitInt(current.maxTools, 0, 1000),
    maxMinutes: parseLimitInt(current.maxMinutes, 0, 1440)
  }

  const invalidSpec = EXECUTION_LIMITS.find((spec) => parsedMap[spec.key] === null)
  const isDirty = EXECUTION_LIMITS.some((spec) => {
    const parsed = parsedMap[spec.key]
    if (parsed === null) return current[spec.key] !== saved[spec.key]
    return String(parsed) !== saved[spec.key]
  })

  const handleFieldChange = (key: ExecutionLimitKey, nextValue: string): void => {
    setStatusMessage(null)
    setDraft((prev) => ({ ...(prev ?? saved), [key]: nextValue }))
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (
      parsedMap.maxSteps === null ||
      parsedMap.maxTools === null ||
      parsedMap.maxMinutes === null
    ) {
      return
    }

    if (
      await patch({
        maxSteps: parsedMap.maxSteps,
        maxTools: parsedMap.maxTools,
        maxMinutes: parsedMap.maxMinutes
      })
    ) {
      setDraft(null)
      setStatusMessage('Turn budgets saved.')
    }
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => void handleSubmit(event)}>
      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        description="Zero leaves a turn limit unset. Each new attempt starts a fresh budget."
        icon={<GaugeIcon />}
        padded={false}
        title="Turn budgets"
      >
        {EXECUTION_LIMITS.map((spec) => (
          <LimitRow
            invalid={parsedMap[spec.key] === null}
            key={spec.key}
            onChange={(nextValue) => handleFieldChange(spec.key, nextValue)}
            rawValue={current[spec.key]}
            spec={spec}
          />
        ))}
      </SettingsSectionCard>

      <div className="flex flex-wrap items-center justify-between gap-3 px-0.5">
        <div className="min-w-0 flex-1">
          {invalidSpec ? (
            <p className="text-xs text-danger" role="alert">
              {invalidSpec.label} must be a whole number between {invalidSpec.min.toLocaleString()}{' '}
              and {invalidSpec.max.toLocaleString()}.
            </p>
          ) : statusMessage ? (
            <p className="text-xs text-success" role="status">
              {statusMessage}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isDirty ? (
            <Button
              disabled={saving}
              ink={false}
              onClick={() => {
                setDraft(null)
                setStatusMessage(null)
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              Reset
            </Button>
          ) : null}
          <Button
            disabled={saving || !isDirty || Boolean(invalidSpec)}
            ink={true}
            size="sm"
            type="submit"
          >
            Save limits
          </Button>
        </div>
      </div>
    </form>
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
  if (rs.implementationEffort !== defRs.implementationEffort) count += 1
  if (rs.verificationEffort !== defRs.verificationEffort) count += 1
  if (rs.escalateAfterVerifyFailures !== defRs.escalateAfterVerifyFailures) count += 1
  if (rs.allowBudgetMode !== defRs.allowBudgetMode) count += 1
  if (gate.detectAntiCheat !== defGate.detectAntiCheat) count += 1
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

function SmallNumberControl({
  ariaLabel,
  value,
  min,
  max,
  unit,
  disabled,
  onCommit
}: {
  ariaLabel: string
  value: number
  min: number
  max: number
  unit: string
  disabled?: boolean
  onCommit: (next: number) => void
}): React.JSX.Element {
  const [draft, setDraft] = React.useState<string | null>(null)
  const raw = draft ?? String(value)
  const parsed = parseLimitInt(raw, min, max)
  const invalid = parsed === null

  const commit = (): void => {
    if (draft === null) return
    if (parsed !== null && parsed !== value) {
      onCommit(parsed)
    }
    setDraft(null)
  }

  return (
    <InputGroup aria-invalid={invalid || undefined} className="w-32" ink={false}>
      <InputGroupInput
        aria-invalid={invalid || undefined}
        aria-label={ariaLabel}
        className="text-right font-mono text-xs tabular-nums"
        disabled={disabled}
        inputMode="numeric"
        max={max}
        min={min}
        onBlur={commit}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          }
          if (event.key === 'Escape') {
            setDraft(null)
          }
        }}
        step={1}
        type="number"
        value={raw}
      />
      <InputGroupAddon
        align="inline-end"
        className="font-mono text-[11px] font-normal text-text-tertiary"
      >
        {unit}
      </InputGroupAddon>
    </InputGroup>
  )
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
  const appendText = appendDraft ?? value.appendSystemPrompt
  const appendDirty = appendText.trim() !== value.appendSystemPrompt
  const appendId = React.useId()

  const updateHarness = (updater: (current: HarnessSettings) => HarnessSettings): void => {
    void patch((current) => ({ harness: updater(current.harness) }))
  }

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
      contentClassName={settingsRowListClass}
      description="Built-in coding harness extensions that verify edits, prevent stalls, and tune reasoning across turns."
      icon={<ShieldCheckIcon />}
      padded={false}
      title="Coding harness & quality"
    >
      <SettingsRow
        help="Validate edit targets before retrying failed patches and break repetitive edit loops."
        title="Edit feedback & retry breaker"
      >
        <Toggle
          aria-label="Edit feedback & retry breaker"
          checked={harness.editFeedback}
          ink={false}
          onCheckedChange={(editFeedback) =>
            updateHarness((current) => ({ ...current, editFeedback }))
          }
        />
      </SettingsRow>
      <SettingsRow
        help="Inject a compact snapshot of git status, project layout, and tooling at turn start."
        title="Workspace snapshot on turn start"
      >
        <Toggle
          aria-label="Workspace snapshot on turn start"
          checked={harness.localContextSnapshot}
          ink={false}
          onCheckedChange={(localContextSnapshot) =>
            updateHarness((current) => ({ ...current, localContextSnapshot }))
          }
        />
      </SettingsRow>
      <SettingsRow
        help="Require fresh test or check evidence after code edits and guard against test-bypass shortcuts."
        title="Pre-completion verification gate"
      >
        <Toggle
          aria-label="Pre-completion verification gate"
          checked={harness.verificationGate.enabled}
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
        resetLabel="Reset harness advanced"
        summary="Reasoning sandwich, critic, prompt & tools"
        title="Advanced"
      >
        <SettingsRow
          help="Vary reasoning depth by phase: high for planning and verification, lighter during implementation."
          title="Adaptive reasoning effort (Reasoning Sandwich)"
        >
          <Toggle
            aria-label="Adaptive reasoning effort"
            checked={harness.reasoningSandwich.enabled}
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
            <SettingsRow
              help="Reasoning effort during the initial planning steps."
              title="Planning effort"
            >
              <RadioSelect
                align="end"
                aria-label="Planning effort"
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
              help="Reasoning effort while writing code and applying edits."
              title="Implementation effort"
            >
              <RadioSelect
                align="end"
                aria-label="Implementation effort"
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
              help="Reasoning effort when verifying results before completion."
              title="Verification effort"
            >
              <RadioSelect
                align="end"
                aria-label="Verification effort"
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
              help="Step up implementation effort after this many verification failures (0 disables escalation)."
              title="Escalate after verify failures"
            >
              <SmallNumberControl
                ariaLabel="Escalate after verify failures"
                max={5}
                min={0}
                onCommit={(escalateAfterVerifyFailures) =>
                  updateHarness((current) => ({
                    ...current,
                    reasoningSandwich: {
                      ...current.reasoningSandwich,
                      escalateAfterVerifyFailures
                    }
                  }))
                }
                unit="fails"
                value={harness.reasoningSandwich.escalateAfterVerifyFailures}
              />
            </SettingsRow>
            <SettingsRow
              help="Also apply effort scheduling to models using token-budget thinking rather than native effort levels."
              title="Allow budget-mode models"
            >
              <Toggle
                aria-label="Allow budget-mode models"
                checked={harness.reasoningSandwich.allowBudgetMode}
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

        <SettingsRow
          help="Block edits that skip tests, silence assertions, or weaken lint checks while the verification gate is active."
          title="Anti-cheat guard"
        >
          <Toggle
            aria-label="Anti-cheat guard"
            checked={harness.verificationGate.detectAntiCheat}
            disabled={!harness.verificationGate.enabled}
            ink={false}
            onCheckedChange={(detectAntiCheat) =>
              updateHarness((current) => ({
                ...current,
                verificationGate: { ...current.verificationGate, detectAntiCheat }
              }))
            }
          />
        </SettingsRow>
        <SettingsRow
          help="Check that cited file paths and line numbers exist before concluding."
          title="Verify file:line citations"
        >
          <Toggle
            aria-label="Verify file:line citations"
            checked={harness.verificationGate.verifyCitations}
            disabled={!harness.verificationGate.enabled}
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
          help="Prompt the agent to audit its changes against your original request before finishing."
          title="Pre-completion spec audit"
        >
          <Toggle
            aria-label="Pre-completion spec audit"
            checked={harness.verificationGate.requireSpecAudit}
            disabled={!harness.verificationGate.enabled}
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
          help="Maximum follow-up nudges when edits finish without a verification pass (0–5)."
          title="Max unverified nudges"
        >
          <SmallNumberControl
            ariaLabel="Max unverified nudges"
            disabled={!harness.verificationGate.enabled}
            max={5}
            min={0}
            onCommit={(maxUnverifiedNudges) =>
              updateHarness((current) => ({
                ...current,
                verificationGate: { ...current.verificationGate, maxUnverifiedNudges }
              }))
            }
            unit="nudges"
            value={harness.verificationGate.maxUnverifiedNudges}
          />
        </SettingsRow>
        <SettingsRow
          help="Nudge the agent if it repeats the same failing tool call this many times (0 disables)."
          title="Stall repeat threshold"
        >
          <SmallNumberControl
            ariaLabel="Stall repeat threshold"
            disabled={!harness.verificationGate.enabled}
            max={10}
            min={0}
            onCommit={(stallRepeatThreshold) =>
              updateHarness((current) => ({
                ...current,
                verificationGate: { ...current.verificationGate, stallRepeatThreshold }
              }))
            }
            unit="repeats"
            value={harness.verificationGate.stallRepeatThreshold}
          />
        </SettingsRow>
        <SettingsRow
          help="Detect back-and-forth revert edits on the same file and steer the agent out of the loop."
          title="Detect edit oscillation"
        >
          <Toggle
            aria-label="Detect edit oscillation"
            checked={harness.verificationGate.detectOscillation}
            disabled={!harness.verificationGate.enabled}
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
          help="Nudge after this many consecutive read-only calls without progress (0 disables)."
          title="Read drift threshold"
        >
          <SmallNumberControl
            ariaLabel="Read drift threshold"
            disabled={!harness.verificationGate.enabled}
            max={30}
            min={0}
            onCommit={(readDriftThreshold) =>
              updateHarness((current) => ({
                ...current,
                verificationGate: { ...current.verificationGate, readDriftThreshold }
              }))
            }
            unit="reads"
            value={harness.verificationGate.readDriftThreshold}
          />
        </SettingsRow>

        <SettingsRow
          help="Run an independent second-pass review against your original specification before completing code edits."
          title="Independent Spec Critic"
        >
          <Toggle
            aria-label="Independent Spec Critic"
            checked={harness.specCritic.enabled}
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
              help="Model used to audit changes before completion."
              onChange={(model) =>
                updateHarness((current) => ({
                  ...current,
                  specCritic: { ...current.specCritic, model }
                }))
              }
              title="Spec Critic model"
              value={harness.specCritic.model}
            />
            <SettingsRow
              help="Reasoning effort used for the Spec Critic pass."
              title="Spec Critic thinking effort"
            >
              <SettingsSegmentedControl
                aria-label="Spec Critic thinking effort"
                onValueChange={(thinkingEffort) =>
                  updateHarness((current) => ({
                    ...current,
                    specCritic: { ...current.specCritic, thinkingEffort }
                  }))
                }
                options={CRITIC_EFFORT_OPTIONS}
                value={
                  harness.specCritic.thinkingEffort === 'medium' ||
                  harness.specCritic.thinkingEffort === 'high'
                    ? harness.specCritic.thinkingEffort
                    : 'low'
                }
              />
            </SettingsRow>
            <SettingsRow
              help="Send the git diff to the critic instead of raw tool logs whenever git is available."
              title="Prefer git diff review"
            >
              <Toggle
                aria-label="Prefer git diff review"
                checked={harness.specCritic.preferDiff}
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
              help="Fail open and accept the turn if the critic exceeds this timeout (5–120 sec)."
              title="Spec Critic timeout"
            >
              <SmallNumberControl
                ariaLabel="Spec Critic timeout"
                max={120}
                min={5}
                onCommit={(criticTimeoutSeconds) =>
                  updateHarness((current) => ({
                    ...current,
                    specCritic: { ...current.specCritic, criticTimeoutSeconds }
                  }))
                }
                unit="sec"
                value={harness.specCritic.criticTimeoutSeconds}
              />
            </SettingsRow>
          </>
        ) : null}

        <SettingsRow
          help="Choose the base system prompt style used on new turns."
          title="System prompt preset"
        >
          <SettingsSegmentedControl
            aria-label="System prompt preset"
            onValueChange={(promptPreset) => void patch({ promptPreset })}
            options={PROMPT_PRESET_OPTIONS}
            value={value.promptPreset}
          />
        </SettingsRow>

        <div className="space-y-2 px-4 py-3.5">
          <div className="flex items-baseline justify-between gap-2">
            <label className="text-[13.5px] font-medium text-text-primary" htmlFor={appendId}>
              Custom system prompt addendum
            </label>
            <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
              {appendText.length.toLocaleString()} / {MAX_APPEND_PROMPT_LENGTH.toLocaleString()}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-text-tertiary">
            Appended to the system prompt on every new turn across all workspaces.
          </p>
          <Textarea
            className="min-h-24 font-mono text-xs"
            id={appendId}
            ink={false}
            maxLength={MAX_APPEND_PROMPT_LENGTH}
            onChange={(event) => {
              setAppendNotice(null)
              setAppendDraft(event.target.value)
            }}
            placeholder="Optional persistent instructions appended to every turn..."
            value={appendText}
          />
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span className="text-xs text-success" role="status">
              {appendNotice ?? ''}
            </span>
            <div className="flex items-center gap-2">
              {appendDirty ? (
                <Button
                  disabled={saving}
                  ink={false}
                  onClick={() => {
                    setAppendDraft(null)
                    setAppendNotice(null)
                  }}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  Discard
                </Button>
              ) : null}
              <Button
                disabled={saving || !appendDirty}
                ink={false}
                onClick={() => {
                  const trimmed = appendText.trim()
                  void patch({ appendSystemPrompt: trimmed }).then((ok) => {
                    if (ok) {
                      setAppendDraft(null)
                      setAppendNotice(trimmed ? 'Addendum saved.' : 'Addendum cleared.')
                    }
                  })
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                Save addendum
              </Button>
            </div>
          </div>
        </div>

        <div className="space-y-2.5 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[13.5px] font-medium text-text-primary">Exclude built-in tools</p>
              <p className="mt-0.5 text-xs leading-relaxed text-text-tertiary">
                Remove specific tools from the model schema on new turns. Excluded tools cannot be
                called even when permitted.
              </p>
            </div>
            {value.excludeTools.length > 0 ? (
              <Badge
                className="font-mono text-[11px] tabular-nums"
                ink={false}
                size="sm"
                variant="warning"
              >
                {value.excludeTools.length} excluded
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Exclude built-in tools">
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
                : 'New research profile'}
          </DialogTitle>
          <DialogDescription>
            {removing
              ? 'Turns using this profile will fall back to the built-in Researcher. This cannot be undone.'
              : 'Workers receive these instructions with each assignment. They use the conversation model and can only read and search.'}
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
                <FieldDescription>
                  A short role title shown in your research profile list.
                </FieldDescription>
              </Field>

              <Field>
                <div className="flex items-baseline justify-between gap-2">
                  <FieldLabel htmlFor={instructionsId}>Instructions</FieldLabel>
                  <span
                    aria-live="polite"
                    className={
                      remainingChars <= 150
                        ? 'font-mono text-[11px] text-warning tabular-nums'
                        : 'font-mono text-[11px] text-text-tertiary tabular-nums'
                    }
                  >
                    {role.instructions.length.toLocaleString()} /{' '}
                    {MAX_INSTRUCTIONS_LENGTH.toLocaleString()}
                  </span>
                </div>
                <Textarea
                  className="min-h-36"
                  id={instructionsId}
                  ink={false}
                  maxLength={MAX_INSTRUCTIONS_LENGTH}
                  onChange={(event) => setRole({ ...role, instructions: event.target.value })}
                  placeholder="Check for regressions, inspect edge cases, and cite affected files with line numbers."
                  value={role.instructions}
                />
                <FieldDescription>
                  Keep instructions focused on what workers should look for and how to report back.
                </FieldDescription>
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
            {removing ? 'Delete profile' : exists ? 'Save changes' : 'Save and select'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ProfileRow({
  name,
  description,
  icon,
  builtIn = false,
  active,
  onSelect,
  onEdit
}: {
  name: string
  description: string
  icon: React.ReactNode
  builtIn?: boolean
  active: boolean
  onSelect: () => void
  onEdit?: () => void
}): React.JSX.Element {
  return (
    <div
      className={
        active
          ? 'flex items-start justify-between gap-3 bg-brand-surface px-4 py-3 transition-[background-color] duration-150 ease-out motion-reduce:transition-none'
          : 'flex items-start justify-between gap-3 px-4 py-3 transition-[background-color] duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none'
      }
    >
      <button
        aria-pressed={active}
        className="group/profile-row flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        onClick={() => {
          if (!active) onSelect()
        }}
        type="button"
      >
        <span
          aria-hidden="true"
          className={
            active
              ? 'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-brand-surface text-brand [&_svg]:size-3.5'
              : 'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface-well text-text-secondary [&_svg]:size-3.5'
          }
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-[13.5px] leading-snug font-medium text-text-primary wrap-anywhere">
              {name}
            </span>
            {builtIn ? (
              <Badge ink={false} size="sm" variant="secondary">
                Built-in
              </Badge>
            ) : null}
            {active ? (
              <Badge
                className="border-brand-border bg-brand-surface text-brand"
                ink={false}
                size="sm"
                variant="outline"
              >
                <CheckIcon aria-hidden="true" />
                Active
              </Badge>
            ) : (
              <span
                aria-hidden="true"
                className="text-xs font-medium text-text-tertiary opacity-0 transition-opacity duration-150 group-hover/profile-row:opacity-100 group-focus-visible/profile-row:opacity-100 motion-reduce:transition-none"
              >
                Select
              </span>
            )}
          </span>
          <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-text-tertiary">
            {description}
          </span>
        </span>
      </button>

      {onEdit ? (
        <div className="flex shrink-0 items-center pt-0.5">
          <IconTooltipButton
            className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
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

  return (
    <PolicyPage
      description="Configure research delegation, coding harness extensions, and turn budgets. Changes apply to new turns."
      icon={<BotIcon />}
      title="Agents"
    >
      {(value, _update, saving, error, patch) => {
        const { research } = value
        const profileCount = research.roles.length + 1
        const changeResearch = (delta: Partial<Research>): Promise<boolean> =>
          patch((current) => ({ research: { ...current.research, ...delta } }))

        return (
          <>
            <SettingsSectionCard
              contentClassName={settingsRowListClass}
              description="Read-only workers use the chat model to investigate workspace questions."
              icon={<TelescopeIcon />}
              padded={false}
              title="Research workers"
            >
              <SettingsRow
                help="Allow Mico to send assignments to research workers."
                title="Enable delegation"
              >
                <Toggle
                  aria-label="Enable delegation"
                  checked={research.enabled}
                  ink={false}
                  onCheckedChange={(enabled) => void changeResearch({ enabled })}
                />
              </SettingsRow>
              <SettingsRow
                help="Workers can inherit the conversation history. Turn this off to send only the assignment, profile, and project guidance."
                title="Allow shared context"
              >
                <Toggle
                  aria-label="Allow shared context"
                  checked={research.allowFork}
                  disabled={!research.enabled}
                  ink={false}
                  onCheckedChange={(allowFork) => void changeResearch({ allowFork })}
                />
              </SettingsRow>
              <ResearchLimitsDisclosure
                onSave={changeResearch}
                research={research}
                saving={saving}
              />
            </SettingsSectionCard>

            <SettingsSectionCard
              action={
                <Button
                  disabled={research.roles.length >= MAX_PROFILES}
                  ink={false}
                  onClick={() =>
                    setEditing({ id: crypto.randomUUID(), name: '', instructions: '' })
                  }
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <PlusIcon />
                  New profile
                </Button>
              }
              contentClassName={settingsRowListClass}
              description="Choose the instructions sent to read-only workers. Up to 20 custom profiles."
              icon={<BotIcon />}
              padded={false}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>Research profiles</span>
                  <Badge className="tabular-nums" ink={false} size="sm" variant="secondary">
                    {profileCount} {profileCount === 1 ? 'profile' : 'profiles'}
                  </Badge>
                </span>
              }
            >
              <ProfileRow
                active={research.selected === null}
                builtIn
                description="Default read-only workspace investigator using the conversation model."
                icon={<BotIcon />}
                name="Researcher"
                onSelect={() => void changeResearch({ selected: null })}
              />
              {research.roles.map((role) => (
                <ProfileRow
                  active={research.selected === role.id}
                  description={role.instructions}
                  icon={<SparklesIcon />}
                  key={role.id}
                  name={role.name}
                  onEdit={() => setEditing(role)}
                  onSelect={() => void changeResearch({ selected: role.id })}
                />
              ))}
            </SettingsSectionCard>

            <CodingHarnessSection patch={patch} saving={saving} value={value} />

            <TurnBudgetsForm patch={patch} saving={saving} value={value} />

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
