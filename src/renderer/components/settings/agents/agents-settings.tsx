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
  Textarea,
  Toggle
} from '@mico/ui'
import type { AgentSettings, ResearchRole } from '@shared/ipc/schemas/agent-settings'
import {
  BotIcon,
  CheckIcon,
  GaugeIcon,
  PencilIcon,
  PlusIcon,
  SparklesIcon,
  TelescopeIcon,
  Trash2Icon
} from 'lucide-react'
import * as React from 'react'
import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAlert, SettingsSectionCard } from '../settings-shell'
import { PolicyPage, type PolicyUpdate } from './policy-page'

type Research = AgentSettings['research']

type LimitKey = 'maxSteps' | 'maxTools' | 'maxMinutes' | 'tasks' | 'steps' | 'timeout'

interface LimitsDraft {
  maxSteps: string
  maxTools: string
  maxMinutes: string
  tasks: string
  steps: string
  timeout: string
}

interface LimitSpec {
  key: LimitKey
  label: string
  hint: string
  min: number
  max: number
  unit: string
  allowUnlimited?: boolean
}

const EXECUTION_LIMITS: readonly LimitSpec[] = [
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

const RESEARCH_LIMITS: readonly LimitSpec[] = [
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

const ALL_LIMITS: readonly LimitSpec[] = [...EXECUTION_LIMITS, ...RESEARCH_LIMITS]
const MAX_INSTRUCTIONS_LENGTH = 2000
const MAX_PROFILES = 20

function limitsFromSettings(settings: AgentSettings): LimitsDraft {
  return {
    maxSteps: String(settings.maxSteps),
    maxTools: String(settings.maxTools),
    maxMinutes: String(settings.maxMinutes),
    tasks: String(settings.research.tasks),
    steps: String(settings.research.steps),
    timeout: String(settings.research.timeout)
  }
}

function parseLimitInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return null
  return num
}

function LimitRow({
  spec,
  rawValue,
  invalid,
  onChange
}: {
  spec: LimitSpec
  rawValue: string
  invalid: boolean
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

function LimitsForm({
  value,
  update,
  saving
}: {
  value: AgentSettings
  update: PolicyUpdate
  saving: boolean
}): React.JSX.Element {
  const saved = limitsFromSettings(value)
  const [draft, setDraft] = React.useState<LimitsDraft | null>(null)
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null)

  const current = draft ?? saved

  const parsedMap = {
    maxSteps: parseLimitInt(current.maxSteps, 0, 500),
    maxTools: parseLimitInt(current.maxTools, 0, 1000),
    maxMinutes: parseLimitInt(current.maxMinutes, 0, 1440),
    tasks: parseLimitInt(current.tasks, 1, 6),
    steps: parseLimitInt(current.steps, 2, 5),
    timeout: parseLimitInt(current.timeout, 5, 120)
  }

  const invalidSpec = ALL_LIMITS.find((spec) => parsedMap[spec.key] === null)
  const isDirty = ALL_LIMITS.some((spec) => {
    const parsed = parsedMap[spec.key]
    if (parsed === null) return current[spec.key] !== saved[spec.key]
    return String(parsed) !== saved[spec.key]
  })

  const handleFieldChange = (key: LimitKey, nextValue: string): void => {
    setStatusMessage(null)
    setDraft((prev) => ({ ...(prev ?? saved), [key]: nextValue }))
  }

  const handleReset = (): void => {
    setDraft(null)
    setStatusMessage(null)
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (
      parsedMap.maxSteps === null ||
      parsedMap.maxTools === null ||
      parsedMap.maxMinutes === null ||
      parsedMap.tasks === null ||
      parsedMap.steps === null ||
      parsedMap.timeout === null
    ) {
      return
    }

    const next: AgentSettings = {
      ...value,
      maxSteps: parsedMap.maxSteps,
      maxTools: parsedMap.maxTools,
      maxMinutes: parsedMap.maxMinutes,
      research: {
        ...value.research,
        tasks: parsedMap.tasks,
        steps: parsedMap.steps,
        timeout: parsedMap.timeout
      }
    }

    if (await update(next)) {
      setDraft(null)
      setStatusMessage('Limits saved.')
    }
  }

  return (
    <form className="flex flex-col gap-6" onSubmit={(event) => void handleSubmit(event)}>
      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        description="Zero leaves a turn limit unset. Each new attempt starts a fresh budget."
        icon={<GaugeIcon />}
        padded={false}
        title="Execution limits"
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

      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        description="Each worker has its own time and step limits."
        icon={<TelescopeIcon />}
        padded={false}
        title="Research limits"
      >
        {RESEARCH_LIMITS.map((spec) => (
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
              onClick={handleReset}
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
      description="Choose how Mico delegates research and when it should stop. Changes apply to new turns."
      icon={<BotIcon />}
      title="Agents"
    >
      {(value, update, saving, error) => {
        const { research } = value
        const profileCount = research.roles.length + 1
        const change = (patch: Partial<Research>): Promise<boolean> =>
          update({ ...value, research: { ...research, ...patch } })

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
                  onCheckedChange={(enabled) => void change({ enabled })}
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
                  onCheckedChange={(allowFork) => void change({ allowFork })}
                />
              </SettingsRow>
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
                onSelect={() => void change({ selected: null })}
              />
              {research.roles.map((role) => (
                <ProfileRow
                  active={research.selected === role.id}
                  description={role.instructions}
                  icon={<SparklesIcon />}
                  key={role.id}
                  name={role.name}
                  onEdit={() => setEditing(role)}
                  onSelect={() => void change({ selected: role.id })}
                />
              ))}
            </SettingsSectionCard>

            <LimitsForm saving={saving} update={update} value={value} />

            {editing ? (
              <AgentEditor
                close={() => setEditing(undefined)}
                draft={editing}
                error={error}
                key={editing.id}
                research={research}
                save={change}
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
