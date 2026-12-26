import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  IconTooltipButton
} from '@mico/ui'
import { MAX_SCHEDULED_TASKS } from '@shared/ipc/schemas/tasks'
import { PlusIcon, RefreshCwIcon } from 'lucide-react'
import type * as React from 'react'

import {
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { TaskEditorDialog } from './task-editor-dialog'
import { TaskRunsSection } from './task-runs-section'
import { useTasksSettings } from './use-tasks-settings'

function TasksSettings({
  onOpenSession
}: {
  onOpenSession?: (sessionId: string) => void
}): React.JSX.Element {
  const {
    projects,
    projectsError,
    tasks,
    busy,
    runningId,
    pendingRuns,
    error,
    dialogError,
    notice,
    copiedId,
    showAllTasks,
    editing,
    deleting,
    setDeleting,
    toggleShowAllTasks,
    refresh,
    openNewTask,
    openEditTask,
    closeEditor,
    addTemplate,
    saveTask,
    toggleTask,
    runTaskNow,
    confirmDelete,
    copyPrompt
  } = useTasksSettings()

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
      description="Schedule recurring reminders and read-only background checks while Mico is open."
      title="Scheduled tasks"
    >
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
        <SettingsSectionCard aria-label="Loading scheduled tasks" padded={false}>
          <SettingsRowsSkeleton label="Loading scheduled tasks" />
        </SettingsSectionCard>
      ) : tasks ? (
        <TaskRunsSection
          busy={busy}
          copiedId={copiedId}
          onAddTemplate={(template) => void addTemplate(template)}
          onCopy={(task) => void copyPrompt(task)}
          onDelete={setDeleting}
          onEdit={openEditTask}
          onOpenNewTask={openNewTask}
          onOpenSession={onOpenSession}
          onRunNow={(task) => void runTaskNow(task)}
          onToggle={(taskId, enabled) => void toggleTask(taskId, enabled)}
          onToggleShowAll={toggleShowAllTasks}
          pendingRuns={pendingRuns}
          projects={projects}
          runningId={runningId}
          showAllTasks={showAllTasks}
          tasks={list}
        />
      ) : null}

      {editing ? (
        <TaskEditorDialog
          draft={editing.task}
          error={dialogError}
          isExisting={editing.isExisting}
          key={editing.task.id}
          onClose={closeEditor}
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
              Remove “{deleting?.title}”? Existing chats created by previous runs are kept.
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
