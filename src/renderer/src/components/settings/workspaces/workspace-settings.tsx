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
  Bookmark,
  Button,
  Card,
  CardContent,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  IconTooltipButton,
  Input,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { Archive, Check, Folder, FolderOpen, FolderOutput, Pencil, PlusIcon, X } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsPageShell } from '../settings-shell'

function WorkspaceSettings(): React.JSX.Element {
  const [projects, setProjects] = React.useState<WorkspaceProject[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [renamingId, setRenamingId] = React.useState<string | null>(null)
  const [renameDraft, setRenameDraft] = React.useState('')
  const [archiveProject, setArchiveProject] = React.useState<WorkspaceProject | null>(null)

  const loadProjects = React.useCallback(async (): Promise<void> => {
    setError(null)
    try {
      setProjects(await window.api.workspaces.list())
    } catch {
      setError('Workspaces could not be loaded. Try opening Workspace Settings again.')
    } finally {
      setIsLoading(false)
    }
  }, [])

  React.useEffect(() => {
    let active = true
    void window.api.workspaces.list().then(
      (loadedProjects) => {
        if (!active) return
        setProjects(loadedProjects)
        setIsLoading(false)
      },
      () => {
        if (!active) return
        setError('Workspaces could not be loaded. Try opening Workspace Settings again.')
        setIsLoading(false)
      }
    )
    return () => {
      active = false
    }
  }, [])

  const addProject = async (): Promise<void> => {
    setError(null)
    try {
      const project = await window.api.workspaces.addFromDialog()
      if (!project) return
      await loadProjects()
    } catch {
      setError('The selected folder could not be added. Choose an existing folder and try again.')
    }
  }
  const setDefault = async (projectId: string): Promise<void> => {
    setError(null)
    try {
      await window.api.workspaces.setDefault(projectId)
      await loadProjects()
    } catch {
      setError('The default workspace could not be changed. Try again.')
    }
  }
  const revealWorkspace = async (projectId: string): Promise<void> => {
    setError(null)
    try {
      await window.api.workspaces.reveal(projectId)
    } catch {
      setError('The workspace folder could not be opened. Try again.')
    }
  }
  const saveRename = async (projectId: string): Promise<void> => {
    const name = renameDraft.trim()
    if (!name) return
    setError(null)
    try {
      await window.api.workspaces.rename({ projectId, name })
      setRenamingId(null)
      await loadProjects()
    } catch {
      setError('The workspace name could not be changed. Try again.')
    }
  }
  const cancelRename = (): void => {
    setRenamingId(null)
    setRenameDraft('')
  }
  const confirmArchive = async (): Promise<void> => {
    if (!archiveProject) return
    setError(null)
    try {
      await window.api.workspaces.archive(archiveProject.id)
      setArchiveProject(null)
      await loadProjects()
    } catch {
      setArchiveProject(null)
      setError('The workspace could not be archived. Choose another default workspace first.')
    }
  }

  const showHeaderAction = isLoading || projects.length > 0

  return (
    <>
      <SettingsPageShell
        actions={
          showHeaderAction ? (
            <Button onClick={() => void addProject()} size="sm" type="button" variant="outline">
              <PlusIcon aria-hidden="true" />
              Add Workspace
            </Button>
          ) : undefined
        }
        description="Local project folders available for conversations and workspace skills."
        icon={<FolderOpen />}
        title="Workspaces"
      >
        {error ? <SettingsAlert variant="destructive">{error}</SettingsAlert> : null}
        {isLoading ? (
          <div className="flex min-h-40 items-center justify-center">
            <Spinner className="size-5 text-text-tertiary" />
          </div>
        ) : projects.length ? (
          <TooltipProvider delayDuration={350}>
            <div className="flex flex-col gap-3">
              {projects.map((project) => {
                const bookmarkLabel = project.isDefault
                  ? `${project.name} is the default workspace`
                  : `Set ${project.name} as default`

                return (
                  <Card
                    as="section"
                    className="gap-0 py-0"
                    key={project.id}
                    seed={project.id}
                    stock="card"
                  >
                    <CardContent className="px-5 py-4">
                      {renamingId === project.id ? (
                        <div className="flex items-center gap-2">
                          <Folder aria-hidden="true" className="size-4 shrink-0 text-brand" />
                          <Input
                            aria-label="Workspace name"
                            autoFocus
                            className="h-8 min-w-0 flex-1"
                            onChange={(event) => setRenameDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') void saveRename(project.id)
                              if (event.key === 'Escape') cancelRename()
                            }}
                            value={renameDraft}
                          />
                          <IconTooltipButton
                            icon={<Check aria-hidden="true" className="size-3.5" />}
                            label={`Save ${project.name} name`}
                            onClick={() => void saveRename(project.id)}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          />
                          <IconTooltipButton
                            icon={<X aria-hidden="true" className="size-3.5" />}
                            label={`Cancel renaming ${project.name}`}
                            onClick={cancelRename}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          />
                        </div>
                      ) : (
                        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
                          <div className="flex min-w-0 items-start gap-3">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Bookmark
                                  aria-label={bookmarkLabel}
                                  className="-mt-4 shrink-0"
                                  onPressedChange={() => {
                                    if (!project.isDefault) void setDefault(project.id)
                                  }}
                                  pressed={project.isDefault}
                                  seed={project.id}
                                  size="sm"
                                  tone="marker"
                                />
                              </TooltipTrigger>
                              <TooltipContent side="top">{bookmarkLabel}</TooltipContent>
                            </Tooltip>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <Folder aria-hidden="true" className="size-4 shrink-0 text-brand" />
                                <h3 className="truncate text-sm font-semibold text-text-primary">
                                  {project.name}
                                </h3>
                                {project.isDefault ? (
                                  <Badge ink={false} size="sm" variant="secondary">
                                    Default
                                  </Badge>
                                ) : null}
                                {!project.rootPath ? (
                                  <Badge ink={false} size="sm" variant="warning">
                                    Unavailable
                                  </Badge>
                                ) : null}
                              </div>
                              <p
                                className="mt-1 truncate pl-6 font-mono text-xs text-text-tertiary"
                                title={project.rootPath}
                              >
                                {project.rootPath}
                              </p>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5 self-end sm:self-center">
                            <IconTooltipButton
                              icon={<FolderOutput aria-hidden="true" className="size-3.5" />}
                              label={`Reveal ${project.name} in folder`}
                              onClick={() => void revealWorkspace(project.id)}
                              size="icon-xs"
                              type="button"
                              variant="ghost"
                            />
                            <IconTooltipButton
                              icon={<Pencil aria-hidden="true" className="size-3.5" />}
                              label={`Rename ${project.name}`}
                              onClick={() => {
                                setRenamingId(project.id)
                                setRenameDraft(project.name)
                              }}
                              size="icon-xs"
                              type="button"
                              variant="ghost"
                            />
                            <IconTooltipButton
                              disabled={project.isDefault}
                              icon={<Archive aria-hidden="true" className="size-3.5" />}
                              label={`Archive ${project.name}`}
                              onClick={() => setArchiveProject(project)}
                              size="icon-xs"
                              type="button"
                              variant="ghost"
                            />
                          </div>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          </TooltipProvider>
        ) : (
          <Empty className="border bg-card/60 py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Folder aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No workspaces yet</EmptyTitle>
              <EmptyDescription>
                Add a local folder to start a workspace for project conversations and skills.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={() => void addProject()} size="sm" type="button">
                <PlusIcon aria-hidden="true" />
                Add Workspace
              </Button>
            </EmptyContent>
          </Empty>
        )}
      </SettingsPageShell>
      <AlertDialog
        open={archiveProject !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveProject(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive {archiveProject?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes it from new-chat selection. Existing chats retain their saved folder.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmArchive()} variant="destructive">
              Archive workspace
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export { WorkspaceSettings }
