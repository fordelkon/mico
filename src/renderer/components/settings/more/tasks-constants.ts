import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { ScheduledTaskView, TaskCadence, TaskExecutionMode } from '@shared/ipc/schemas/tasks'

import type { SegmentedOption } from '../settings-controls'

const TASKS_VISIBLE_CAP = 10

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

type NormalizedTaskInput = Pick<
  ScheduledTaskView,
  | 'id'
  | 'title'
  | 'prompt'
  | 'cadence'
  | 'time'
  | 'dayOfWeek'
  | 'projectId'
  | 'notes'
  | 'mode'
  | 'enabled'
>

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

function scopedWorkspaceName(
  projectId: string | null,
  projects: readonly WorkspaceProject[]
): string | null {
  if (projectId === null) return 'Default workspace'
  const match = projects.find((project) => project.id === projectId)
  return match ? match.name : 'Archived workspace'
}

function formatSchedule(task: Pick<ScheduledTaskView, 'cadence' | 'time' | 'dayOfWeek'>): string {
  if (task.cadence === 'manual') return 'Manual'
  const dayLabel = DAY_OF_WEEK_OPTIONS[task.dayOfWeek]?.label
  const cadenceLabel =
    task.cadence === 'weekly' && dayLabel
      ? `Weekly (${dayLabel.slice(0, 3)})`
      : CADENCE_LABELS[task.cadence]
  return `${cadenceLabel} at ${task.time}`
}

export {
  CADENCE_LABELS,
  CADENCE_OPTIONS,
  createEmptyTask,
  DAY_OF_WEEK_OPTIONS,
  EXECUTION_MODE_OPTIONS,
  formatCopyText,
  formatDateTime,
  formatSchedule,
  type NormalizedTaskInput,
  scopedWorkspaceName,
  STARTER_TEMPLATES,
  type StarterTemplate,
  TASKS_VISIBLE_CAP,
  type TaskValidationErrors,
  toTaskInput
}
