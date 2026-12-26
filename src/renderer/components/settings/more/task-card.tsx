import {
  Badge,
  Button,
  DropdownMenuItem,
  DropdownMenuSeparator,
  IconMenuButton,
  Spinner,
  Toggle
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { ScheduledTaskView } from '@shared/ipc/schemas/tasks'
import {
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlayIcon,
  Trash2Icon
} from 'lucide-react'
import type * as React from 'react'

import { formatDateTime, formatSchedule, scopedWorkspaceName } from './tasks-constants'

interface TaskCardProps {
  task: ScheduledTaskView
  projects: readonly WorkspaceProject[]
  copied: boolean
  running: boolean
  runBlocked: boolean
  disabled: boolean
  onCopy: () => void
  onRunNow: () => void
  onOpenSession?: (sessionId: string) => void
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
}

function TaskCard({
  task,
  projects,
  copied,
  running,
  runBlocked,
  disabled,
  onCopy,
  onRunNow,
  onOpenSession,
  onToggle,
  onEdit,
  onDelete
}: TaskCardProps): React.JSX.Element {
  const scope = scopedWorkspaceName(task.projectId, projects)
  const exceptionStatus =
    task.lastRunStatus === 'failed'
      ? { label: 'Failed', variant: 'destructive' as const }
      : task.lastRunStatus === 'skipped'
        ? { label: 'Skipped', variant: 'warning' as const }
        : null

  return (
    <div
      className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-4 py-3.5 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none"
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('button, [role="switch"], [role="menu"], [role="menuitem"]')
        ) {
          return
        }
        if (!disabled) onEdit()
      }}
    >
      <div
        className={
          task.enabled
            ? 'min-w-0 flex-[1_1_16rem] cursor-pointer space-y-1.5'
            : 'min-w-0 flex-[1_1_16rem] cursor-pointer space-y-1.5 opacity-60'
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] leading-snug font-medium text-text-primary wrap-anywhere">
            {task.title}
          </span>
          {exceptionStatus ? (
            <Badge ink={false} size="sm" variant={exceptionStatus.variant}>
              {exceptionStatus.label}
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-tertiary tabular-nums">
          <span>{formatSchedule(task)}</span>
          <span>{task.mode === 'run-readonly' ? 'Read-only background' : 'Notification'}</span>
          {scope ? <span className="max-w-44 truncate">{scope}</span> : null}
          {task.nextRunAt ? (
            <span>Next: {formatDateTime(task.nextRunAt)}</span>
          ) : task.cadence !== 'manual' ? (
            <span>Paused</span>
          ) : null}
          {task.lastRunAt ? <span>Last: {formatDateTime(task.lastRunAt)}</span> : null}
        </div>

        <p className="line-clamp-2 text-xs leading-relaxed text-text-secondary">{task.prompt}</p>

        {task.lastError ? (
          <p className="text-xs text-danger wrap-anywhere">{task.lastError}</p>
        ) : null}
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
          disabled={disabled || running || runBlocked}
          ink={false}
          onClick={onRunNow}
          size="xs"
          type="button"
          variant="outline"
        >
          {running ? <Spinner /> : <PlayIcon className="size-3" />}
          {running ? 'Running…' : 'Run now'}
        </Button>
        <Toggle
          aria-label={`Enable ${task.title}`}
          checked={task.enabled}
          disabled={disabled}
          ink={false}
          onCheckedChange={onToggle}
        />
        <IconMenuButton
          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          disabled={disabled}
          icon={<MoreHorizontalIcon className="size-4" />}
          ink={false}
          label={`More actions for ${task.title}`}
          menuAlign="end"
          size="icon-sm"
        >
          <DropdownMenuItem onSelect={onEdit}>
            <PencilIcon className="size-3.5" />
            Edit task
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onCopy}>
            {copied ? (
              <CheckIcon className="size-3.5 text-success" />
            ) : (
              <CopyIcon className="size-3.5" />
            )}
            {copied ? 'Copied prompt' : 'Copy prompt'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onDelete} variant="destructive">
            <Trash2Icon className="size-3.5" />
            Delete task
          </DropdownMenuItem>
        </IconMenuButton>
      </div>
    </div>
  )
}

export { TaskCard }
