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
  FieldError,
  FieldLabel,
  Input,
  RadioSelect,
  Spinner,
  Textarea
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { ScheduledTaskInputSchema } from '@shared/ipc/schemas/tasks'
import * as React from 'react'

import { SettingsSegmentedControl } from '../settings-controls'
import { SettingsAdvancedDisclosure, SettingsAlert, SettingsHelpTip } from '../settings-shell'
import {
  CADENCE_OPTIONS,
  DAY_OF_WEEK_OPTIONS,
  EXECUTION_MODE_OPTIONS,
  type NormalizedTaskInput,
  type TaskValidationErrors
} from './tasks-constants'

interface TaskEditorDialogProps {
  draft: NormalizedTaskInput
  isExisting: boolean
  projects: readonly WorkspaceProject[]
  saving: boolean
  error: string | null
  onSave: (task: NormalizedTaskInput) => Promise<boolean>
  onClose: () => void
}

function TaskEditorDialog({
  draft,
  isExisting,
  projects,
  saving,
  error,
  onSave,
  onClose
}: TaskEditorDialogProps): React.JSX.Element {
  const [task, setTask] = React.useState<NormalizedTaskInput>(draft)
  const [errors, setErrors] = React.useState<TaskValidationErrors>({})

  const promptId = React.useId()
  const titleId = React.useId()
  const timeId = React.useId()
  const notesId = React.useId()

  const baseOptions = [
    { value: '', label: 'Default workspace' },
    ...projects.map(({ id, name }) => ({ value: id, label: name }))
  ]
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
            Schedule a notification reminder or a read-only background check while Mico is open.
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
                className="min-h-28 text-[13px]"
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
                  (Read, Grep, Glob), no shell or write access, no approval prompts, and a 12-step /
                  3-minute limit.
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
              {task.cadence !== 'manual' ? (
                <Field disabled={saving} invalid={Boolean(errors.time)}>
                  <FieldLabel htmlFor={timeId}>Time</FieldLabel>
                  <Input
                    aria-invalid={Boolean(errors.time) || undefined}
                    className="text-xs tabular-nums"
                    disabled={saving}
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
              ) : null}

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
              title="Checklist & notes"
            >
              <Field invalid={Boolean(errors.notes)}>
                <div className="flex items-center gap-1.5">
                  <FieldLabel htmlFor={notesId}>Checklist &amp; notes</FieldLabel>
                  <SettingsHelpTip
                    content="Appended below the prompt when this task runs or is copied."
                    label="About checklist and notes"
                  />
                </div>
                <Textarea
                  aria-invalid={Boolean(errors.notes) || undefined}
                  className="min-h-20 text-[13px]"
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

export { TaskEditorDialog }
