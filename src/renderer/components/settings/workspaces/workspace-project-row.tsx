import {
  Badge,
  Button,
  IconTooltipButton,
  Input,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { Archive, Check, FolderOutput, Pencil, Pin, StarIcon, X } from 'lucide-react'
import * as React from 'react'

interface WorkspaceProjectRowProps {
  project: WorkspaceProject
  refCount: number
  isRenaming: boolean
  renameDraft: string
  busy: boolean
  onRenameDraftChange: (draft: string) => void
  onSaveRename: (projectId: string) => void
  onCancelRename: () => void
  onBeginRename: (project: WorkspaceProject) => void
  onSetDefault: (projectId: string) => void
  onOpenPinned: (project: WorkspaceProject) => void
  onReveal: (projectId: string) => void
  onRequestArchive: (project: WorkspaceProject) => void
}

function WorkspaceProjectRow({
  project,
  refCount,
  isRenaming,
  renameDraft,
  busy,
  onRenameDraftChange,
  onSaveRename,
  onCancelRename,
  onBeginRename,
  onSetDefault,
  onOpenPinned,
  onReveal,
  onRequestArchive
}: WorkspaceProjectRowProps): React.JSX.Element {
  const bookmarkLabel = project.isDefault
    ? `${project.name} is the default workspace`
    : `Set ${project.name} as default`
  const errorId = React.useId()
  const renameError = !renameDraft.trim()
    ? 'Enter a workspace name.'
    : renameDraft.trim().length > 200
      ? 'Use 200 characters or fewer.'
      : undefined

  return (
    <section className="px-4 py-3.5">
      {isRenaming ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-describedby={renameError ? errorId : undefined}
            aria-invalid={Boolean(renameError)}
            aria-label="Workspace name"
            autoFocus
            className="h-8 min-w-0 flex-1"
            disabled={busy}
            ink={false}
            onChange={(event) => onRenameDraftChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter' && !renameError) onSaveRename(project.id)
              if (event.key === 'Escape') onCancelRename()
            }}
            value={renameDraft}
          />
          <IconTooltipButton
            className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={busy || Boolean(renameError)}
            icon={<Check aria-hidden="true" className="size-3.5" />}
            ink={false}
            label={`Save ${project.name} name`}
            onClick={() => onSaveRename(project.id)}
            size="icon-sm"
            type="button"
            variant="ghost"
          />
          <IconTooltipButton
            className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={busy}
            icon={<X aria-hidden="true" className="size-3.5" />}
            ink={false}
            label={`Cancel renaming ${project.name}`}
            onClick={onCancelRename}
            size="icon-sm"
            type="button"
            variant="ghost"
          />
          {renameError ? (
            <p className="basis-full text-xs text-danger" id={errorId} role="alert">
              {renameError}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <IconTooltipButton
              aria-pressed={project.isDefault}
              className={
                project.isDefault
                  ? 'shrink-0 rounded-lg text-brand hover:bg-brand-surface hover:text-brand'
                  : 'shrink-0 rounded-lg text-text-tertiary/60 hover:bg-surface-hover hover:text-brand'
              }
              disabled={busy}
              icon={
                <StarIcon
                  aria-hidden="true"
                  className={project.isDefault ? 'size-4 fill-brand text-brand' : 'size-4'}
                />
              }
              ink={false}
              label={bookmarkLabel}
              onClick={() => {
                if (!project.isDefault) onSetDefault(project.id)
              }}
              size="icon-sm"
              tooltip={bookmarkLabel}
              type="button"
              variant="ghost"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="truncate text-sm font-medium text-text-primary">{project.name}</h3>
                {project.isDefault ? (
                  <Badge ink={false} size="sm" variant="secondary">
                    Default
                  </Badge>
                ) : null}
                {project.available === false ? (
                  <Badge ink={false} size="sm" variant="warning">
                    Unavailable
                  </Badge>
                ) : null}
              </div>
              <p
                className="mt-0.5 truncate font-mono text-xs text-text-tertiary"
                title={project.rootPath}
              >
                {project.rootPath}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1 self-end sm:self-center">
            <Button
              aria-label={`Pinned references for ${project.name}${refCount > 0 ? ` (${refCount})` : ''}`}
              className={
                refCount > 0
                  ? 'h-7 gap-1 rounded-lg px-2 text-xs text-brand tabular-nums hover:bg-brand-surface hover:text-brand'
                  : 'h-7 gap-1 rounded-lg px-2 text-xs text-text-secondary tabular-nums hover:bg-surface-hover hover:text-text-primary'
              }
              ink={false}
              onClick={() => onOpenPinned(project)}
              size="xs"
              type="button"
              variant="ghost"
            >
              <Pin aria-hidden="true" className="size-3.5" />
              <span>{refCount > 0 ? `Pinned (${refCount})` : 'Pinned'}</span>
            </Button>
            <IconTooltipButton
              className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={project.available === false}
              icon={<FolderOutput aria-hidden="true" className="size-3.5" />}
              ink={false}
              label={`Reveal ${project.name} in folder`}
              onClick={() => onReveal(project.id)}
              size="icon-sm"
              tooltip={
                project.available === false
                  ? 'Folder is not available on disk'
                  : `Reveal ${project.name} in folder`
              }
              type="button"
              variant="ghost"
            />
            <IconTooltipButton
              className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={busy}
              icon={<Pencil aria-hidden="true" className="size-3.5" />}
              ink={false}
              label={`Rename ${project.name}`}
              onClick={() => onBeginRename(project)}
              size="icon-sm"
              type="button"
              variant="ghost"
            />
            {project.isDefault ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <Button
                      aria-label={`Archive ${project.name}`}
                      className="rounded-lg text-text-secondary"
                      disabled
                      ink={false}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <Archive aria-hidden="true" className="size-3.5" />
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={6}>
                  Set another workspace as default before archiving.
                </TooltipContent>
              </Tooltip>
            ) : (
              <IconTooltipButton
                className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                disabled={busy}
                icon={<Archive aria-hidden="true" className="size-3.5" />}
                ink={false}
                label={`Archive ${project.name}`}
                onClick={() => onRequestArchive(project)}
                size="icon-sm"
                type="button"
                variant="ghost"
              />
            )}
          </div>
        </div>
      )}
    </section>
  )
}

export { WorkspaceProjectRow }
