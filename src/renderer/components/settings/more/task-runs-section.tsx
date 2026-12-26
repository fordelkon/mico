import { Button, Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { ScheduledTaskView } from '@shared/ipc/schemas/tasks'
import { PlusIcon } from 'lucide-react'
import type * as React from 'react'

import { settingsEntityListClass } from '../settings-controls'
import { SettingsSectionCard } from '../settings-shell'
import { TaskCard } from './task-card'
import {
  formatSchedule,
  STARTER_TEMPLATES,
  type StarterTemplate,
  TASKS_VISIBLE_CAP
} from './tasks-constants'

interface TaskRunsSectionProps {
  tasks: readonly ScheduledTaskView[]
  projects: readonly WorkspaceProject[]
  busy: boolean
  copiedId: string | null
  runningId: string | null
  pendingRuns: ReadonlySet<string>
  showAllTasks: boolean
  onToggleShowAll: () => void
  onOpenNewTask: () => void
  onAddTemplate: (template: StarterTemplate) => void
  onCopy: (task: ScheduledTaskView) => void
  onDelete: (task: ScheduledTaskView) => void
  onEdit: (task: ScheduledTaskView) => void
  onOpenSession?: (sessionId: string) => void
  onRunNow: (task: ScheduledTaskView) => void
  onToggle: (taskId: string, enabled: boolean) => void
}

function TaskRunsSection({
  tasks,
  projects,
  busy,
  copiedId,
  runningId,
  pendingRuns,
  showAllTasks,
  onToggleShowAll,
  onOpenNewTask,
  onAddTemplate,
  onCopy,
  onDelete,
  onEdit,
  onOpenSession,
  onRunNow,
  onToggle
}: TaskRunsSectionProps): React.JSX.Element {
  const visibleTasks = showAllTasks ? tasks : tasks.slice(0, TASKS_VISIBLE_CAP)
  const hiddenTasksCount = tasks.length - visibleTasks.length

  return (
    <SettingsSectionCard
      anchorId="settings-tasks-list"
      contentClassName={tasks.length > 0 ? settingsEntityListClass : undefined}
      description={
        runningId
          ? 'One background task is running. You can still send reminders.'
          : 'Tasks run locally while Mico is open. Background runs use read-only tools only.'
      }
      padded={false}
      title="Tasks"
    >
      {tasks.length === 0 ? (
        <Empty className="border-0 px-6 py-10" ink={false}>
          <EmptyHeader>
            <EmptyTitle>No scheduled tasks yet</EmptyTitle>
            <EmptyDescription>
              Create a scheduled reminder or a read-only background check, or start from a template.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="gap-4">
            <Button disabled={busy} ink={true} onClick={onOpenNewTask} size="sm" type="button">
              <PlusIcon />
              New task
            </Button>
            <div className="w-full space-y-2 border-t border-border-hairline pt-4 text-left">
              <p className="text-center text-xs text-text-tertiary">Starter templates</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {STARTER_TEMPLATES.map((template) => (
                  <button
                    className="flex cursor-pointer flex-col items-start gap-1 rounded-lg bg-surface-well p-3 text-left transition-colors duration-150 ease-ll-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
                    disabled={busy}
                    key={template.id}
                    onClick={() => onAddTemplate(template)}
                    type="button"
                  >
                    <span className="text-xs font-medium text-text-primary">{template.title}</span>
                    <span className="text-xs text-text-tertiary tabular-nums">
                      {formatSchedule(template)},{' '}
                      {template.mode === 'run-readonly' ? 'Read-only' : 'Reminder'}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </EmptyContent>
        </Empty>
      ) : (
        <>
          {visibleTasks.map((task) => (
            <TaskCard
              copied={copiedId === task.id}
              disabled={busy}
              key={task.id}
              onCopy={() => onCopy(task)}
              onDelete={() => onDelete(task)}
              onEdit={() => onEdit(task)}
              onOpenSession={onOpenSession}
              onRunNow={() => onRunNow(task)}
              onToggle={(enabled) => onToggle(task.id, enabled)}
              projects={projects}
              running={runningId === task.id || pendingRuns.has(task.id)}
              runBlocked={task.mode === 'run-readonly' && runningId !== null}
              task={task}
            />
          ))}
          {tasks.length > TASKS_VISIBLE_CAP ? (
            <div className="flex justify-center px-4 py-2">
              <Button ink={false} onClick={onToggleShowAll} size="xs" type="button" variant="ghost">
                {showAllTasks ? 'Show less' : `Show more (${hiddenTasksCount})`}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </SettingsSectionCard>
  )
}

export { TaskRunsSection }
