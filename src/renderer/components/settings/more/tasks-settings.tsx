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
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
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
  Textarea,
  Toggle
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  CalendarClockIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  PencilIcon,
  PlusIcon,
  SparklesIcon,
  Trash2Icon
} from 'lucide-react'
import * as React from 'react'
import * as z from 'zod'
import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { useWorkspaceSettings } from '../workspaces/use-workspace-settings'

const STORAGE_KEY = 'mico.scheduled-tasks.v1'

const CadenceSchema = z.enum(['daily', 'weekdays', 'weekly', 'manual'])
type TaskCadence = z.output<typeof CadenceSchema>

const ScheduledTaskSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(4000),
  cadence: CadenceSchema,
  time: z.string().regex(/^\d{2}:\d{2}$/),
  projectId: z.string().min(1).max(512).nullable(),
  notes: z.string().trim().max(1000),
  enabled: z.boolean()
})

const ScheduledTasksListSchema = z.array(ScheduledTaskSchema).max(50)

type ScheduledTask = z.output<typeof ScheduledTaskSchema>

const CADENCE_OPTIONS: readonly SegmentedOption<TaskCadence>[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'manual', label: 'Manual' }
]

const CADENCE_LABELS = {
  daily: 'Daily',
  weekdays: 'Weekdays',
  weekly: 'Weekly',
  manual: 'Manual'
} as const satisfies Record<TaskCadence, string>

interface StarterTemplate {
  id: string
  title: string
  cadence: TaskCadence
  time: string
  prompt: string
  notes: string
}

const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  {
    id: 'dependency-check',
    title: 'Daily dependency check',
    cadence: 'daily',
    time: '09:00',
    prompt:
      'Review outdated dependencies, lockfile drift, and security advisories in this workspace. Summarize high-priority updates before making any edits.',
    notes: 'Group findings by severity and call out any major version bumps.'
  },
  {
    id: 'weekly-changelog',
    title: 'Weekly changelog summary',
    cadence: 'weekly',
    time: '10:00',
    prompt:
      'Inspect commits merged over the last 7 days and draft a concise changelog grouped into Features, Fixes, and Internal improvements.',
    notes: 'Focus on user-visible behavior and link relevant PRs or scopes.'
  }
]

type TaskValidationErrors = Partial<Record<'title' | 'prompt' | 'time' | 'notes', string>>

function loadTasksFromStorage(): ScheduledTask[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsedJson: unknown = JSON.parse(raw)
    const validated = ScheduledTasksListSchema.safeParse(parsedJson)
    return validated.success ? validated.data : []
  } catch {
    return []
  }
}

function saveTasksToStorage(tasks: readonly ScheduledTask[]): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks))
    return true
  } catch {
    return false
  }
}

function createEmptyTask(): ScheduledTask {
  return {
    id: crypto.randomUUID(),
    title: '',
    prompt: '',
    cadence: 'daily',
    time: '09:00',
    projectId: null,
    notes: '',
    enabled: true
  }
}

function formatCopyText(task: ScheduledTask): string {
  if (!task.notes.trim()) return task.prompt
  return `${task.prompt}\n\nNotes:\n${task.notes}`
}

function workspaceName(projectId: string | null, projects: readonly WorkspaceProject[]): string {
  if (projectId === null) return 'All workspaces'
  const match = projects.find((project) => project.id === projectId)
  return match ? match.name : 'Archived workspace'
}

function TaskRow({
  task,
  projects,
  copied,
  onCopy,
  onToggle,
  onEdit,
  onDelete
}: {
  task: ScheduledTask
  projects: readonly WorkspaceProject[]
  copied: boolean
  onCopy: () => void
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
}): React.JSX.Element {
  const scope = workspaceName(task.projectId, projects)

  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-4 py-3.5 transition-[background-color] duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none">
      <div
        className={
          task.enabled
            ? 'min-w-0 flex-[1_1_16rem] space-y-1.5'
            : 'min-w-0 flex-[1_1_16rem] space-y-1.5 opacity-60'
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13.5px] leading-snug font-medium text-text-primary wrap-anywhere">
            {task.title}
          </span>
          <Badge ink={false} size="sm" variant="secondary">
            {CADENCE_LABELS[task.cadence]}
          </Badge>
          {task.cadence !== 'manual' ? (
            <span className="inline-flex items-center gap-1 rounded-md border border-border-hairline bg-surface-well px-1.5 py-0.5 font-mono text-[11px] text-text-secondary tabular-nums">
              <ClockIcon aria-hidden="true" className="size-3 text-text-tertiary" />
              {task.time}
            </span>
          ) : null}
          <Badge ink={false} size="sm" variant="outline">
            <FolderIcon aria-hidden="true" />
            <span className="max-w-40 truncate">{scope}</span>
          </Badge>
        </div>

        <p className="line-clamp-2 text-xs leading-relaxed text-text-secondary">{task.prompt}</p>

        {task.notes ? (
          <p className="line-clamp-1 text-[11px] text-text-tertiary">Notes: {task.notes}</p>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
        <Button ink={false} onClick={onCopy} size="xs" type="button" variant="outline">
          {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
          {copied ? 'Copied' : 'Copy prompt'}
        </Button>
        <Toggle
          aria-label={`Enable ${task.title}`}
          checked={task.enabled}
          ink={false}
          onCheckedChange={onToggle}
        />
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          icon={<PencilIcon />}
          ink={false}
          label={`Edit ${task.title}`}
          onClick={onEdit}
          size="icon-sm"
          tooltip="Edit task"
        />
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-danger-surface hover:text-danger"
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
  onSave,
  onClose
}: {
  draft: ScheduledTask
  isExisting: boolean
  projects: WorkspaceProject[]
  onSave: (task: ScheduledTask) => void
  onClose: () => void
}): React.JSX.Element {
  const [task, setTask] = React.useState<ScheduledTask>(draft)
  const [advancedOpen, setAdvancedOpen] = React.useState(Boolean(draft.notes.trim()))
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

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()

    const candidate: ScheduledTask = {
      ...task,
      title: task.title.trim(),
      prompt: task.prompt.trim(),
      notes: task.notes.trim(),
      time: task.time || '09:00'
    }

    const parsed = ScheduledTaskSchema.safeParse(candidate)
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
    onSave(parsed.data)
    onClose()
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {isExisting ? 'Edit task' : 'New scheduled task'}
          </DialogTitle>
          <DialogDescription>
            Save a recurring prompt reminder locally so you can review and run it in chat when
            ready.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex min-h-0 flex-1 flex-col"
          id="scheduled-task-form"
          onSubmit={handleSubmit}
        >
          <DialogBody className="-mx-(--dialog-p) flex min-w-0 flex-col gap-4 px-(--dialog-p) py-1">
            <Field invalid={Boolean(errors.prompt)}>
              <FieldLabel htmlFor={promptId}>What to do</FieldLabel>
              <Textarea
                aria-invalid={Boolean(errors.prompt) || undefined}
                autoFocus
                className="min-h-28"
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
              <FieldLabel>Cadence</FieldLabel>
              <SettingsSegmentedControl
                aria-label="Task cadence"
                onValueChange={(cadence) => setTask({ ...task, cadence })}
                options={CADENCE_OPTIONS}
                value={task.cadence}
              />
            </Field>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <Field disabled={task.cadence === 'manual'} invalid={Boolean(errors.time)}>
                <FieldLabel htmlFor={timeId}>Time</FieldLabel>
                <Input
                  aria-invalid={Boolean(errors.time) || undefined}
                  className="font-mono text-xs tabular-nums"
                  disabled={task.cadence === 'manual'}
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

              <Field>
                <FieldLabel>Workspace</FieldLabel>
                <RadioSelect
                  aria-label="Task workspace"
                  className="w-full max-w-full justify-between [&_span]:truncate"
                  ink={false}
                  onValueChange={(projectId) => setTask({ ...task, projectId: projectId || null })}
                  options={options}
                  value={scopeValue}
                />
              </Field>
            </div>

            <Collapsible onOpenChange={setAdvancedOpen} open={advancedOpen}>
              <CollapsibleTrigger asChild>
                <Button
                  className="w-full justify-between px-2 text-xs text-text-secondary hover:text-text-primary"
                  ink={false}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <ChevronRightIcon
                      aria-hidden="true"
                      className="size-3.5 transition-transform duration-150 ease-out group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
                    />
                    Advanced
                  </span>
                  <span className="text-[11px] font-normal text-text-tertiary">
                    Optional checklist &amp; notes
                  </span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-2.5" ink={false} marginRule="pencil">
                <Field invalid={Boolean(errors.notes)}>
                  <FieldLabel htmlFor={notesId}>Checklist &amp; notes</FieldLabel>
                  <Textarea
                    aria-invalid={Boolean(errors.notes) || undefined}
                    className="min-h-20"
                    id={notesId}
                    ink={false}
                    maxLength={1000}
                    onChange={(event) => {
                      clearError('notes')
                      setTask({ ...task, notes: event.target.value })
                    }}
                    placeholder="Verification steps, target files, or output formatting guidance."
                    value={task.notes}
                  />
                  <FieldDescription>
                    Appended below the prompt when you copy this task into a chat.
                  </FieldDescription>
                  <FieldError ink={false}>{errors.notes}</FieldError>
                </Field>
              </CollapsibleContent>
            </Collapsible>
          </DialogBody>

          <DialogFooter className="mt-4">
            <Button ink={false} onClick={onClose} size="sm" type="button" variant="ghost">
              Cancel
            </Button>
            <Button ink={true} size="sm" type="submit">
              {isExisting ? 'Save task' : 'Create task'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function TasksSettings(): React.JSX.Element {
  const { projects, error: projectsError } = useWorkspaceSettings()
  const [tasks, setTasks] = React.useState<ScheduledTask[]>(() => loadTasksFromStorage())
  const [storageError, setStorageError] = React.useState<string | null>(null)
  const [copyFeedbackError, setCopyFeedbackError] = React.useState<string | null>(null)
  const [copiedId, setCopiedId] = React.useState<string | null>(null)
  const [editing, setEditing] = React.useState<{ task: ScheduledTask; isExisting: boolean } | null>(
    null
  )
  const [deleting, setDeleting] = React.useState<ScheduledTask | null>(null)
  const copyTimerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => {
    return () => window.clearTimeout(copyTimerRef.current)
  }, [])

  const persist = (nextTasks: ScheduledTask[]): void => {
    setTasks(nextTasks)
    if (saveTasksToStorage(nextTasks)) {
      setStorageError(null)
    } else {
      setStorageError(
        'Could not save scheduled tasks to local storage. Changes may not persist after closing Mico.'
      )
    }
  }

  const openNewTask = (): void => {
    setEditing({ task: createEmptyTask(), isExisting: false })
  }

  const addTemplate = (template: StarterTemplate): void => {
    const nextTask: ScheduledTask = {
      id: crypto.randomUUID(),
      title: template.title,
      prompt: template.prompt,
      cadence: template.cadence,
      time: template.time,
      projectId: null,
      notes: template.notes,
      enabled: true
    }
    persist([...tasks, nextTask])
  }

  const saveTask = (nextTask: ScheduledTask): void => {
    const exists = tasks.some((item) => item.id === nextTask.id)
    const nextTasks = exists
      ? tasks.map((item) => (item.id === nextTask.id ? nextTask : item))
      : [...tasks, nextTask]
    persist(nextTasks)
  }

  const toggleTask = (taskId: string, enabled: boolean): void => {
    persist(tasks.map((item) => (item.id === taskId ? { ...item, enabled } : item)))
  }

  const confirmDelete = (): void => {
    if (!deleting) return
    persist(tasks.filter((item) => item.id !== deleting.id))
    setDeleting(null)
  }

  const copyPrompt = async (task: ScheduledTask): Promise<void> => {
    setCopyFeedbackError(null)
    try {
      await navigator.clipboard.writeText(formatCopyText(task))
      setCopiedId(task.id)
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2000)
    } catch {
      setCopyFeedbackError('Could not copy the prompt to your clipboard. Edit the task to copy it.')
    }
  }

  return (
    <SettingsPageShell
      actions={
        tasks.length > 0 ? (
          <Button disabled={tasks.length >= 50} ink={true} onClick={openNewTask} size="sm">
            <PlusIcon />
            New task
          </Button>
        ) : undefined
      }
      description="Organize recurring prompts and checklists on this device so they are ready to run in chat."
      icon={<CalendarClockIcon />}
      title="Scheduled tasks"
    >
      <SettingsAlert role="note" variant="info">
        Saved recurring prompts are stored locally on this device. Mico keeps tool execution under
        your explicit approval — copy any task prompt into a chat when ready to run it.
      </SettingsAlert>

      {projectsError ? (
        <SettingsAlert role="note" variant="warning">
          {projectsError}
        </SettingsAlert>
      ) : null}
      {storageError ? <SettingsAlert>{storageError}</SettingsAlert> : null}
      {copyFeedbackError ? <SettingsAlert>{copyFeedbackError}</SettingsAlert> : null}

      <SettingsSectionCard
        contentClassName={tasks.length > 0 ? settingsRowListClass : undefined}
        description="Enable or pause reminders and copy any prompt straight into your composer."
        icon={<CalendarClockIcon />}
        padded={false}
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>Saved reminders</span>
            <Badge className="tabular-nums" ink={false} size="sm" variant="secondary">
              {tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}
            </Badge>
          </span>
        }
      >
        {tasks.length === 0 ? (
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
                Save recurring review prompts or add a starter template in one click.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="max-w-md gap-4">
              <Button ink={true} onClick={openNewTask} size="sm" type="button">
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
                      key={template.id}
                      onClick={() => addTemplate(template)}
                      type="button"
                    >
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-primary">
                        <SparklesIcon aria-hidden="true" className="size-3 text-brand" />
                        {template.title}
                      </span>
                      <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
                        {CADENCE_LABELS[template.cadence]} · {template.time}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </EmptyContent>
          </Empty>
        ) : (
          tasks.map((task) => (
            <TaskRow
              copied={copiedId === task.id}
              key={task.id}
              onCopy={() => void copyPrompt(task)}
              onDelete={() => setDeleting(task)}
              onEdit={() => setEditing({ task, isExisting: true })}
              onToggle={(enabled) => toggleTask(task.id, enabled)}
              projects={projects}
              task={task}
            />
          ))
        )}
      </SettingsSectionCard>

      {editing ? (
        <TaskEditorDialog
          draft={editing.task}
          isExisting={editing.isExisting}
          key={editing.task.id}
          onClose={() => setEditing(null)}
          onSave={saveTask}
          projects={projects}
        />
      ) : null}

      <AlertDialog
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
        open={Boolean(deleting)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete scheduled task?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove “{deleting?.title}” from this device? This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ink={false} size="sm">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction ink={false} onClick={confirmDelete} size="sm" variant="destructive">
              Delete task
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsPageShell>
  )
}

export { TasksSettings }
