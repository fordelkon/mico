import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  IconTooltipButton,
  Input,
  RadioSelect,
  Spinner,
  Textarea,
  Toggle
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  MAX_SCHEDULED_TASKS,
  ScheduledTaskInputSchema,
  type ScheduledTaskView,
  type TaskCadence,
  type TaskExecutionMode,
  type TaskRunStatus
} from '@shared/ipc/schemas/tasks'
import type * as z from 'zod'
import {
  ArrowUpRightIcon,
  BellIcon,
  CalendarClockIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SparklesIcon,
  Trash2Icon
} from 'lucide-react'
import * as React from 'react'
import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { useWorkspaceSettings } from '../workspaces/use-workspace-settings'

const CADENCE_OPTIONS: readonly SegmentedOption<TaskCadence>[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'manual', label: 'Manual' }
]

const EXECUTION_MODE_OPTIONS: readonly SegmentedOption<TaskExecutionMode>[] = [
  { value: 'remind', label: 'Remind with notification' },
  { value: 'run-readonly', label: 'Run read-only in background' }
]

const DAY_OF_WEEK_OPTIONS: readonly { value: string; label: string }[] = [
  { value: '0', label: 'Sunday' },
  { value: '1', label: 'Monday' },
  { value: '2', label: 'Tuesday' },
  { value: '3', label: 'Wednesday' },
  { value: '4', label: 'Thursday' },
  { value: '5', label: 'Friday' },
  { value: '6', label: 'Saturday' }
]

const CADENCE_LABELS = {
  daily: 'Daily',
  weekdays: 'Weekdays',
  weekly: 'Weekly',
  manual: 'Manual'
} as const satisfies Record<TaskCadence, string>

const STATUS_BADGES = {
  reminded: { label: 'Reminded', variant: 'secondary' },
  completed: { label: 'Completed', variant: 'success' },
  failed: { label: 'Failed', variant: 'destructive' },
  skipped: { label: 'Skipped', variant: 'warning' }
} as const satisfies Record<
  TaskRunStatus,
  { label: string; variant: 'secondary' | 'success' | 'destructive' | 'warning' }
>

interface StarterTemplate {
  id: string
  title: string
  cadence: TaskCadence
  time: string
  dayOfWeek: number
  mode: TaskExecutionMode
  prompt: string
  notes: string
}

const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  {
    id: 'dependency-check',
    title: 'Daily dependency check',
    cadence: 'daily',
    time: '09:00',
    dayOfWeek: 1,
    mode: 'remind',
    prompt:
      'Review outdated dependencies, lockfile drift, and security advisories in this workspace. Summarize high-priority updates before making any edits.',
    notes: 'Group findings by severity and call out any major version bumps.'
  },
  {
    id: 'weekly-changelog',
    title: 'Weekly changelog summary',
    cadence: 'weekly',
    time: '10:00',
    dayOfWeek: 1,
    mode: 'run-readonly',
    prompt:
      'Inspect recent changes in this workspace and draft a concise summary grouped into Features, Fixes, and Internal improvements.',
    notes: 'Focus on user-visible behavior and cite affected files.'
  }
]

type TaskValidationErrors = Partial<Record<'title' | 'prompt' | 'time' | 'notes', string>>
type NormalizedTaskInput = z.output<typeof ScheduledTaskInputSchema>

function createEmptyTask(): NormalizedTaskInput {
  return {
    id: crypto.randomUUID(),
    title: '',
    prompt: '',
    cadence: 'daily',
    time: '09:00',
    dayOfWeek: 1,
    projectId: null,
    notes: '',
    mode: 'remind',
    enabled: true
  }
}

function toTaskInput(task: ScheduledTaskView): NormalizedTaskInput {
  return {
    id: task.id,
    title: task.title,
    prompt: task.prompt,
    cadence: task.cadence,
    time: task.time,
    dayOfWeek: task.dayOfWeek,
    projectId: task.projectId,
    notes: task.notes,
    mode: task.mode,
    enabled: task.enabled
  }
}

function formatCopyText(task: Pick<NormalizedTaskInput, 'prompt' | 'notes'>): string {
  const notes = task.notes?.trim() ?? ''
  if (!notes) return task.prompt
  return `${task.prompt}\n\nNotes:\n${notes}`
}

function formatDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function workspaceName(projectId: string | null, projects: readonly WorkspaceProject[]): string {
  if (projectId === null) return 'Default workspace'
  const match = projects.find((project) => project.id === projectId)
  return match ? match.name : 'Archived workspace'
}

function TaskRow({
  task,
  projects,
  copied,
  running,
  disabled,
  onCopy,
  onRunNow,
  onOpenSession,
  onToggle,
  onEdit,
  onDelete
}: {
  task: ScheduledTaskView
  projects: readonly WorkspaceProject[]
  copied: boolean
  running: boolean
  disabled: boolean
  onCopy: () => void
  onRunNow: () => void
  onOpenSession?: (sessionId: string) => void
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
}): React.JSX.Element {
  const scope = workspaceName(task.projectId, projects)
  const dayLabel = DAY_OF_WEEK_OPTIONS[task.dayOfWeek]?.label
  const lastStatus = task.lastRunStatus ? STATUS_BADGES[task.lastRunStatus] : null

  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-4 py-3.5 transition-[background-color] duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none">
      <div
        className={
          task.enabled
            ? 'min-w-0 flex-[1_1_16rem] space-y-1.5'
            : 'min-w-0 flex-[1_1_16rem] space-y-1.5 opacity-60'
        }
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[13.5px] leading-snug font-medium text-text-primary wrap-anywhere">
            {task.title}
          </span>
          <Badge ink={false} size="sm" variant="secondary">
            {task.cadence === 'weekly' && dayLabel
              ? `${CADENCE_LABELS[task.cadence]} (${dayLabel.slice(0, 3)})`
              : CADENCE_LABELS[task.cadence]}
          </Badge>
          {task.cadence !== 'manual' ? (
            <span className="inline-flex items-center gap-1 rounded-md border border-border-hairline bg-surface-well px-1.5 py-0.5 font-mono text-[11px] text-text-secondary tabular-nums">
              <ClockIcon aria-hidden="true" className="size-3 text-text-tertiary" />
              {task.time}
            </span>
          ) : null}
          <Badge
            className="border-border-hairline bg-surface-well text-text-secondary"
            ink={false}
            size="sm"
            variant="outline"
          >
            {task.mode === 'run-readonly' ? (
              <SparklesIcon aria-hidden="true" className="size-2.5 text-brand" />
            ) : (
              <BellIcon aria-hidden="true" className="size-2.5" />
            )}
            {task.mode === 'run-readonly' ? 'Read-only background' : 'Notification'}
          </Badge>
          <Badge ink={false} size="sm" variant="outline">
            <FolderIcon aria-hidden="true" />
            <span className="max-w-40 truncate">{scope}</span>
          </Badge>
        </div>

        <p className="line-clamp-2 text-xs leading-relaxed text-text-secondary">{task.prompt}</p>

        {task.notes ? (
          <p className="line-clamp-1 text-[11px] text-text-tertiary">Notes: {task.notes}</p>
        ) : null}

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pt-0.5 text-[11px] text-text-tertiary tabular-nums">
          {task.nextRunAt ? (
            <span>Next run: {formatDateTime(task.nextRunAt)}</span>
          ) : (
            <span>{task.cadence === 'manual' ? 'Manual only' : 'Paused'}</span>
          )}
          {task.lastRunAt && lastStatus ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1.5">
                <span>Last run: {formatDateTime(task.lastRunAt)}</span>
                <Badge ink={false} size="sm" variant={lastStatus.variant}>
                  {lastStatus.label}
                </Badge>
              </span>
            </>
          ) : null}
          {task.lastError ? (
            <span className="text-danger wrap-anywhere">({task.lastError})</span>
          ) : null}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 pt-0.5">
        {task.lastSessionId && onOpenSession ? (
          <Button
            disabled={disabled}
            ink={false}
            onClick={() => {
              if (task.lastSessionId) onOpenSession(task.lastSessionId)
            }}
            size="xs"
            type="button"
            variant="outline"
          >
            Open chat
            <ArrowUpRightIcon className="size-3" />
          </Button>
        ) : null}
        <Button
          disabled={disabled || running}
          ink={false}
          onClick={onRunNow}
          size="xs"
          type="button"
          variant="outline"
        >
          {running ? <Spinner /> : <PlayIcon className="size-3" />}
          Run now
        </Button>
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          icon={copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
          ink={false}
          label={`Copy prompt for ${task.title}`}
          onClick={onCopy}
          size="icon-sm"
          tooltip={copied ? 'Copied' : 'Copy prompt'}
        />
        <Toggle
          aria-label={`Enable ${task.title}`}
          checked={task.enabled}
          disabled={disabled}
          ink={false}
          onCheckedChange={onToggle}
        />
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          disabled={disabled}
          icon={<PencilIcon />}
          ink={false}
          label={`Edit ${task.title}`}
          onClick={onEdit}
          size="icon-sm"
          tooltip="Edit task"
        />
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-danger-surface hover:text-danger"
          disabled={disabled}
          icon={<Trash2Icon />}
          ink={false}
          label={`Delete ${task.title}`}
          onClick={onDelete}
          size="icon-sm"
          tooltip="Delete task"
        />
      </div>
    </div>
  )
}

function TaskEditorDialog({
  draft,
  isExisting,
  projects,
  saving,
  error,
  onSave,
  onClose
}: {
  draft: NormalizedTaskInput
  isExisting: boolean
  projects: WorkspaceProject[]
  saving: boolean
  error: string | null
  onSave: (task: NormalizedTaskInput) => Promise<boolean>
  onClose: () => void
}): React.JSX.Element {
  const [task, setTask] = React.useState<NormalizedTaskInput>(draft)
  const [errors, setErrors] = React.useState<TaskValidationErrors>({})

  const promptId = React.useId()
  const titleId = React.useId()
  const timeId = React.useId()
  const notesId = React.useId()

  const baseOptions = projectOptions(projects)
  const hasMatchingProject = Boolean(
    task.projectId && projects.some((project) => project.id === task.projectId)
  )
  const options =
    task.projectId && !hasMatchingProject
      ? [...baseOptions, { value: task.projectId, label: 'Archived workspace' }]
      : baseOptions
  const scopeValue = task.projectId ?? ''

  const clearError = (field: keyof TaskValidationErrors): void => {
    setErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()

    const candidate: NormalizedTaskInput = {
      ...task,
      title: task.title.trim(),
      prompt: task.prompt.trim(),
      notes: task.notes.trim(),
      time: task.time || '09:00',
      dayOfWeek: task.dayOfWeek,
      mode: task.mode,
      enabled: task.enabled
    }

    const parsed = ScheduledTaskInputSchema.safeParse(candidate)
    if (!parsed.success) {
      const nextErrors: TaskValidationErrors = {}
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (key === 'title') nextErrors.title ??= 'Enter a task title (1–80 characters).'
        else if (key === 'prompt') nextErrors.prompt ??= 'Describe what the prompt should do.'
        else if (key === 'time') nextErrors.time ??= 'Choose a valid time (HH:MM).'
        else if (key === 'notes') nextErrors.notes ??= 'Keep notes under 1,000 characters.'
      }
      setErrors(nextErrors)
      return
    }

    setErrors({})
    if (await onSave(parsed.data)) {
      onClose()
    }
  }

  const mode = task.mode ?? 'remind'
  const notesValue = task.notes ?? ''
  const advancedCount = notesValue.trim().length > 0 ? 1 : 0

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {isExisting ? 'Edit task' : 'New scheduled task'}
          </DialogTitle>
          <DialogDescription>
            Schedule a desktop notification reminder or a bounded read-only background check while
            Mico is running.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex min-h-0 flex-1 flex-col"
          id="scheduled-task-form"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <DialogBody className="-mx-(--dialog-p) flex min-w-0 flex-col gap-4 px-(--dialog-p) py-1">
            <Field invalid={Boolean(errors.prompt)}>
              <FieldLabel htmlFor={promptId}>What to do</FieldLabel>
              <Textarea
                aria-invalid={Boolean(errors.prompt) || undefined}
                autoFocus
                className="min-h-28"
                disabled={saving}
                id={promptId}
                ink={false}
                maxLength={4000}
                onChange={(event) => {
                  clearError('prompt')
                  setTask({ ...task, prompt: event.target.value })
                }}
                placeholder="Check outdated dependencies and summarize breaking changes before editing anything."
                value={task.prompt}
              />
              <FieldError ink={false}>{errors.prompt}</FieldError>
            </Field>

            <Field invalid={Boolean(errors.title)}>
              <FieldLabel htmlFor={titleId}>Title</FieldLabel>
              <Input
                aria-invalid={Boolean(errors.title) || undefined}
                disabled={saving}
                id={titleId}
                ink={false}
                maxLength={80}
                onChange={(event) => {
                  clearError('title')
                  setTask({ ...task, title: event.target.value })
                }}
                placeholder="Daily dependency check"
                value={task.title}
              />
              <FieldError ink={false}>{errors.title}</FieldError>
            </Field>

            <Field>
              <FieldLabel>Execution mode</FieldLabel>
              <SettingsSegmentedControl
                aria-label="Execution mode"
                disabled={saving}
                onValueChange={(nextMode) => setTask({ ...task, mode: nextMode })}
                options={EXECUTION_MODE_OPTIONS}
                value={mode}
              />
              {mode === 'run-readonly' ? (
                <SettingsAlert className="mt-2" role="note" variant="info">
                  Background turns run in a new conversation with built-in read-only tools only
                  (Read, Grep, Glob), no shell or write access, fail-closed approvals, and a hard
                  12-step / 3-minute cap.
                </SettingsAlert>
              ) : null}
            </Field>

            <Field>
              <FieldLabel>Cadence</FieldLabel>
              <SettingsSegmentedControl
                aria-label="Task cadence"
                disabled={saving}
                onValueChange={(cadence) => setTask({ ...task, cadence })}
                options={CADENCE_OPTIONS}
                value={task.cadence}
              />
            </Field>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <Field disabled={saving || task.cadence === 'manual'} invalid={Boolean(errors.time)}>
                <FieldLabel htmlFor={timeId}>Time</FieldLabel>
                <Input
                  aria-invalid={Boolean(errors.time) || undefined}
                  className="font-mono text-xs tabular-nums"
                  disabled={saving || task.cadence === 'manual'}
                  id={timeId}
                  ink={false}
                  onChange={(event) => {
                    clearError('time')
                    setTask({ ...task, time: event.target.value })
                  }}
                  type="time"
                  value={task.time}
                />
                <FieldError ink={false}>{errors.time}</FieldError>
              </Field>

              {task.cadence === 'weekly' ? (
                <Field disabled={saving}>
                  <FieldLabel>Day of week</FieldLabel>
                  <RadioSelect
                    aria-label="Day of week"
                    className="w-full max-w-full justify-between [&_span]:truncate"
                    disabled={saving}
                    ink={false}
                    onValueChange={(day) => setTask({ ...task, dayOfWeek: Number(day) })}
                    options={DAY_OF_WEEK_OPTIONS}
                    value={String(task.dayOfWeek ?? 1)}
                  />
                </Field>
              ) : (
                <Field disabled={saving}>
                  <FieldLabel>Workspace</FieldLabel>
                  <RadioSelect
                    aria-label="Task workspace"
                    className="w-full max-w-full justify-between [&_span]:truncate"
                    disabled={saving}
                    ink={false}
                    onValueChange={(projectId) =>
                      setTask({ ...task, projectId: projectId || null })
                    }
                    options={options}
                    value={scopeValue}
                  />
                </Field>
              )}
            </div>

            {task.cadence === 'weekly' ? (
              <Field disabled={saving}>
                <FieldLabel>Workspace</FieldLabel>
                <RadioSelect
                  aria-label="Task workspace"
                  className="w-full max-w-full justify-between [&_span]:truncate"
                  disabled={saving}
                  ink={false}
                  onValueChange={(projectId) => setTask({ ...task, projectId: projectId || null })}
                  options={options}
                  value={scopeValue}
                />
              </Field>
            ) : null}

            <SettingsAdvancedDisclosure
              customizedCount={advancedCount}
              onReset={() => setTask({ ...task, notes: '' })}
              placement="dialog"
              resetDisabled={saving}
              resetLabel="Clear notes"
              summary="Optional checklist & notes"
              title="Checklist & notes"
            >
              <Field invalid={Boolean(errors.notes)}>
                <FieldLabel htmlFor={notesId}>Checklist &amp; notes</FieldLabel>
                <Textarea
                  aria-invalid={Boolean(errors.notes) || undefined}
                  className="min-h-20"
                  disabled={saving}
                  id={notesId}
                  ink={false}
                  maxLength={1000}
                  onChange={(event) => {
                    clearError('notes')
                    setTask({ ...task, notes: event.target.value })
                  }}
                  placeholder="Verification steps, target files, or output formatting guidance."
                  value={notesValue}
                />
                <FieldDescription>
                  Appended below the prompt when this task runs or when copied into a chat.
                </FieldDescription>
                <FieldError ink={false}>{errors.notes}</FieldError>
              </Field>
            </SettingsAdvancedDisclosure>
          </DialogBody>

          {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}

          <DialogFooter className="mt-4">
            <Button
              disabled={saving}
              ink={false}
              onClick={onClose}
              size="sm"
              type="button"
              variant="ghost"
            >
              Cancel
            </Button>
            <Button disabled={saving} ink={true} size="sm" type="submit">
              {saving ? <Spinner /> : null}
              {isExisting ? 'Save task' : 'Create task'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function TasksSettings({
  onOpenSession
}: {
  onOpenSession?: (sessionId: string) => void
}): React.JSX.Element {
  const { projects, error: projectsError } = useWorkspaceSettings()
  const [tasks, setTasks] = React.useState<ScheduledTaskView[]>()
  const [busy, setBusy] = React.useState(true)
  const [runningId, setRunningId] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [dialogError, setDialogError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [copiedId, setCopiedId] = React.useState<string | null>(null)
  const [editing, setEditing] = React.useState<{
    task: NormalizedTaskInput
    isExisting: boolean
  } | null>(null)
  const [deleting, setDeleting] = React.useState<ScheduledTaskView | null>(null)
  const [revision, reload] = React.useReducer((value: number) => value + 1, 0)
  const copyTimerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => {
    let active = true
    if (!window.api?.tasks?.manage) {
      queueMicrotask(() => {
        if (active) {
          setError('Scheduled tasks are unavailable. Restart Mico and try again.')
          setBusy(false)
        }
      })
      return () => {
        active = false
      }
    }
    void window.api.tasks
      .manage({ action: 'list' })
      .then(
        (view) => {
          if (active) {
            setTasks(view.tasks)
            setError(null)
          }
        },
        (reason) => {
          if (active) {
            setError(
              reason instanceof Error
                ? reason.message
                : 'Could not load scheduled tasks. Try again.'
            )
          }
        }
      )
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [revision])

  const refresh = React.useCallback((): void => {
    setBusy(true)
    setError(null)
    reload()
  }, [])

  React.useEffect(() => {
    if (!window.api?.tasks?.onTriggered) return
    return window.api.tasks.onTriggered(() => {
      reload()
    })
  }, [])

  React.useEffect(() => {
    return () => window.clearTimeout(copyTimerRef.current)
  }, [])

  const openNewTask = (): void => {
    setDialogError(null)
    setEditing({ task: createEmptyTask(), isExisting: false })
  }

  const addTemplate = async (template: StarterTemplate): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const view = await window.api.tasks.manage({
        action: 'save',
        task: {
          id: crypto.randomUUID(),
          title: template.title,
          prompt: template.prompt,
          cadence: template.cadence,
          time: template.time,
          dayOfWeek: template.dayOfWeek,
          projectId: null,
          notes: template.notes,
          mode: template.mode,
          enabled: true
        }
      })
      setTasks(view.tasks)
      setNotice(`Added “${template.title}”.`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not add starter task.')
    } finally {
      setBusy(false)
    }
  }

  const saveTask = async (nextTask: NormalizedTaskInput): Promise<boolean> => {
    setBusy(true)
    setDialogError(null)
    setNotice(null)
    try {
      const view = await window.api.tasks.manage({ action: 'save', task: nextTask })
      setTasks(view.tasks)
      setNotice(`Saved “${nextTask.title}”.`)
      return true
    } catch (reason) {
      setDialogError(
        reason instanceof Error ? reason.message : 'Could not save scheduled task. Try again.'
      )
      return false
    } finally {
      setBusy(false)
    }
  }

  const toggleTask = async (taskId: string, enabled: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const view = await window.api.tasks.manage({ action: 'toggle', id: taskId, enabled })
      setTasks(view.tasks)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update scheduled task.')
    } finally {
      setBusy(false)
    }
  }

  const runTaskNow = async (task: ScheduledTaskView): Promise<void> => {
    setRunningId(task.id)
    setError(null)
    setNotice(null)
    try {
      const view = await window.api.tasks.manage({ action: 'run-now', id: task.id })
      setTasks(view.tasks)
      const updated = view.tasks.find((item) => item.id === task.id)
      if (updated?.lastRunStatus === 'failed') {
        setError(updated.lastError ?? `“${task.title}” failed to run.`)
      } else if (task.mode === 'run-readonly') {
        setNotice(`Ran “${task.title}” in a read-only background chat.`)
      } else {
        setNotice(`Sent reminder notification for “${task.title}”.`)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not trigger task.')
    } finally {
      setRunningId(null)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    if (!deleting) return
    setBusy(true)
    setError(null)
    try {
      const view = await window.api.tasks.manage({ action: 'remove', id: deleting.id })
      setTasks(view.tasks)
      setDeleting(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete scheduled task.')
    } finally {
      setBusy(false)
    }
  }

  const copyPrompt = async (task: ScheduledTaskView): Promise<void> => {
    setError(null)
    try {
      await navigator.clipboard.writeText(formatCopyText(task))
      setCopiedId(task.id)
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2000)
    } catch {
      setError('Could not copy the prompt to your clipboard. Edit the task to copy it.')
    }
  }

  const list = tasks ?? []

  return (
    <SettingsPageShell
      actions={
        <>
          <IconTooltipButton
            className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={busy}
            icon={<RefreshCwIcon />}
            ink={false}
            label="Refresh scheduled tasks"
            onClick={refresh}
            size="icon-sm"
            variant="outline"
          />
          {list.length > 0 ? (
            <Button
              disabled={busy || list.length >= MAX_SCHEDULED_TASKS}
              ink={true}
              onClick={openNewTask}
              size="sm"
            >
              <PlusIcon />
              New task
            </Button>
          ) : null}
        </>
      }
      description="Schedule local notifications or read-only background runs managed by the desktop host while Mico is running."
      icon={<CalendarClockIcon />}
      title="Scheduled tasks"
    >
      <SettingsAlert role="note" variant="info">
        Scheduled tasks run locally inside Mico’s desktop host while the app is open (including when
        minimized to the tray). Background runs are strictly read-only — shell commands, file
        writes, and external MCP tools are never auto-approved unattended.
      </SettingsAlert>

      {projectsError ? (
        <SettingsAlert role="note" variant="warning">
          {projectsError}
        </SettingsAlert>
      ) : null}
      {error ? (
        <SettingsAlert
          action={
            !tasks ? (
              <Button ink={false} onClick={refresh} size="sm" variant="outline">
                Retry
              </Button>
            ) : undefined
          }
        >
          {error}
        </SettingsAlert>
      ) : null}
      {notice ? (
        <SettingsAlert role="status" variant="success">
          {notice}
        </SettingsAlert>
      ) : null}

      {!tasks && busy ? (
        <div className="flex min-h-40 items-center justify-center" role="status">
          <Spinner className="size-5 text-text-tertiary" />
          <span className="sr-only">Loading scheduled tasks</span>
        </div>
      ) : tasks ? (
        <SettingsSectionCard
          contentClassName={list.length > 0 ? settingsRowListClass : undefined}
          description="Toggle schedules, trigger any task immediately, or inspect the last background run."
          icon={<CalendarClockIcon />}
          padded={false}
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>Host schedule</span>
              <Badge className="tabular-nums" ink={false} size="sm" variant="secondary">
                {list.length} / {MAX_SCHEDULED_TASKS} tasks
              </Badge>
            </span>
          }
        >
          {list.length === 0 ? (
            <Empty className="border-0 px-6 py-10" ink={false}>
              <EmptyHeader>
                <EmptyMedia
                  className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                  ink={false}
                  variant="icon"
                >
                  <CalendarClockIcon />
                </EmptyMedia>
                <EmptyTitle>No scheduled tasks yet</EmptyTitle>
                <EmptyDescription>
                  Create a scheduled reminder or a bounded read-only background check, or start from
                  a template.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="max-w-md gap-4">
                <Button disabled={busy} ink={true} onClick={openNewTask} size="sm" type="button">
                  <PlusIcon />
                  New task
                </Button>
                <div className="w-full space-y-2 border-t border-border-hairline pt-4 text-left">
                  <p className="text-center text-[11px] font-medium text-text-tertiary">
                    Starter templates
                  </p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {STARTER_TEMPLATES.map((template) => (
                      <button
                        className="flex flex-col items-start gap-1 rounded-lg border border-border-hairline bg-surface-well p-3 text-left transition-[background-color,border-color] duration-150 ease-out hover:border-border-default hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none"
                        disabled={busy}
                        key={template.id}
                        onClick={() => void addTemplate(template)}
                        type="button"
                      >
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-primary">
                          <SparklesIcon aria-hidden="true" className="size-3 text-brand" />
                          {template.title}
                        </span>
                        <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
                          {CADENCE_LABELS[template.cadence]} · {template.time} ·{' '}
                          {template.mode === 'run-readonly' ? 'Read-only' : 'Reminder'}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </EmptyContent>
            </Empty>
          ) : (
            list.map((task) => (
              <TaskRow
                copied={copiedId === task.id}
                disabled={busy}
                key={task.id}
                onCopy={() => void copyPrompt(task)}
                onDelete={() => setDeleting(task)}
                onEdit={() => {
                  setDialogError(null)
                  setEditing({ task: toTaskInput(task), isExisting: true })
                }}
                onOpenSession={onOpenSession}
                onRunNow={() => void runTaskNow(task)}
                onToggle={(enabled) => void toggleTask(task.id, enabled)}
                projects={projects}
                running={runningId === task.id}
                task={task}
              />
            ))
          )}
        </SettingsSectionCard>
      ) : null}

      {editing ? (
        <TaskEditorDialog
          draft={editing.task}
          error={dialogError}
          isExisting={editing.isExisting}
          key={editing.task.id}
          onClose={() => {
            setDialogError(null)
            setEditing(null)
          }}
          onSave={saveTask}
          projects={projects}
          saving={busy}
        />
      ) : null}

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !busy) setDeleting(null)
        }}
        open={Boolean(deleting)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete scheduled task?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove “{deleting?.title}” from the desktop host schedule? Existing chats created by
              previous runs are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} ink={false} size="sm">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              ink={false}
              onClick={(event) => {
                event.preventDefault()
                void confirmDelete()
              }}
              size="sm"
              variant="destructive"
            >
              Delete task
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsPageShell>
  )
}

export { TasksSettings }
