import { desktopApi, getDesktopApi, useIpcEvent } from '@renderer/api'
import { useWorkspaceCatalog } from '@renderer/stores'
import type { ScheduledTaskView } from '@shared/ipc/schemas/tasks'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import {
  createEmptyTask,
  formatCopyText,
  type NormalizedTaskInput,
  type StarterTemplate,
  toTaskInput
} from './tasks-constants'

function useTasksSettings() {
  const { projects, error: projectsError } = useWorkspaceCatalog()
  const [tasks, setTasks] = React.useState<ScheduledTaskView[]>()
  const [busy, setBusy] = React.useState(true)
  const [hostRunningId, setHostRunningId] = React.useState<string | null>(null)
  const [pendingRuns, setPendingRuns] = React.useState<ReadonlySet<string>>(() => new Set())
  const runningRevision = React.useRef(0)
  const runningId =
    hostRunningId ??
    tasks?.find((item) => item.mode === 'run-readonly' && pendingRuns.has(item.id))?.id ??
    null
  const [error, setError] = React.useState<string | null>(null)
  const [dialogError, setDialogError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [copiedId, setCopiedId] = React.useState<string | null>(null)
  const [showAllTasks, setShowAllTasks] = React.useState(false)
  const [editing, setEditing] = React.useState<{
    task: NormalizedTaskInput
    isExisting: boolean
  } | null>(null)
  const [deleting, setDeleting] = React.useState<ScheduledTaskView | null>(null)
  const [revision, reload] = React.useReducer((value: number) => value + 1, 0)
  const copyTimerRef = React.useRef<number | undefined>(undefined)

  useIpcEvent(getDesktopApi()?.tasks?.onRunningChanged, (taskId) => {
    runningRevision.current += 1
    setHostRunningId(taskId)
  })

  React.useEffect(() => {
    let active = true
    const atRevision = runningRevision.current
    const manageTasks = getDesktopApi()?.tasks?.manage
    if (!manageTasks) {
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
    void manageTasks({ action: 'list' })
      .then(
        (view) => {
          if (active) {
            setTasks(view.tasks)
            if (atRevision === runningRevision.current) setHostRunningId(view.runningTaskId ?? null)
            setError(null)
          }
        },
        (reason) => {
          if (active) {
            setError(cleanIpcMessage(reason, 'Could not load scheduled tasks. Try again.'))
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

  useIpcEvent(getDesktopApi()?.tasks?.onTriggered, () => {
    reload()
  })

  React.useEffect(() => {
    return () => window.clearTimeout(copyTimerRef.current)
  }, [])

  const openNewTask = React.useCallback((): void => {
    setDialogError(null)
    setEditing({ task: createEmptyTask(), isExisting: false })
  }, [])

  const openEditTask = React.useCallback((task: ScheduledTaskView): void => {
    setDialogError(null)
    setEditing({ task: toTaskInput(task), isExisting: true })
  }, [])

  const closeEditor = React.useCallback((): void => {
    setDialogError(null)
    setEditing(null)
  }, [])

  const addTemplate = React.useCallback(async (template: StarterTemplate): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const view = await desktopApi.tasks.manage({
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
      setError(cleanIpcMessage(reason, 'Could not add starter task.'))
    } finally {
      setBusy(false)
    }
  }, [])

  const saveTask = React.useCallback(async (nextTask: NormalizedTaskInput): Promise<boolean> => {
    setBusy(true)
    setDialogError(null)
    setNotice(null)
    try {
      const view = await desktopApi.tasks.manage({ action: 'save', task: nextTask })
      setTasks(view.tasks)
      setNotice(`Saved “${nextTask.title}”.`)
      return true
    } catch (reason) {
      setDialogError(cleanIpcMessage(reason, 'Could not save scheduled task. Try again.'))
      return false
    } finally {
      setBusy(false)
    }
  }, [])

  const toggleTask = React.useCallback(async (taskId: string, enabled: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const view = await desktopApi.tasks.manage({ action: 'toggle', id: taskId, enabled })
      setTasks(view.tasks)
    } catch (reason) {
      setError(cleanIpcMessage(reason, 'Could not update scheduled task.'))
    } finally {
      setBusy(false)
    }
  }, [])

  const runTaskNow = React.useCallback(async (task: ScheduledTaskView): Promise<void> => {
    setPendingRuns((current) => new Set(current).add(task.id))
    setError(null)
    setNotice(null)
    try {
      const view = await desktopApi.tasks.manage({ action: 'run-now', id: task.id })
      setTasks(view.tasks)
      const updated = view.tasks.find((item) => item.id === task.id)
      if (updated?.lastRunStatus === 'skipped') {
        setError(`Skipped “${task.title}”. Wait for the current task to finish and try again.`)
      } else if (updated?.lastRunStatus === 'completed') {
        setNotice(`Ran “${task.title}” in a read-only background chat.`)
      } else if (updated?.lastRunStatus === 'reminded') {
        setNotice(`Sent reminder notification for “${task.title}”.`)
      } else {
        setError(
          updated?.lastError ??
            `Could not confirm the result of “${task.title}”. Refresh tasks and try again.`
        )
      }
    } catch (reason) {
      setError(cleanIpcMessage(reason, 'Could not trigger task.'))
    } finally {
      setPendingRuns((current) => {
        const next = new Set(current)
        next.delete(task.id)
        return next
      })
    }
  }, [])

  const confirmDelete = React.useCallback(async (): Promise<void> => {
    if (!deleting) return
    setBusy(true)
    setError(null)
    try {
      const view = await desktopApi.tasks.manage({ action: 'remove', id: deleting.id })
      setTasks(view.tasks)
      setDeleting(null)
    } catch (reason) {
      setError(cleanIpcMessage(reason, 'Could not delete scheduled task.'))
    } finally {
      setBusy(false)
    }
  }, [deleting])

  const copyPrompt = React.useCallback(async (task: ScheduledTaskView): Promise<void> => {
    setError(null)
    try {
      await navigator.clipboard.writeText(formatCopyText(task))
      setCopiedId(task.id)
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2000)
    } catch {
      setError('Could not copy the prompt to your clipboard. Edit the task to copy it.')
    }
  }, [])

  return {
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
    toggleShowAllTasks: () => setShowAllTasks((prev) => !prev),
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
  }
}

export { useTasksSettings }
