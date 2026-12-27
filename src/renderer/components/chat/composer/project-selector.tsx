import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchPopover,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { ChevronDownIcon, FolderIcon, FolderPlusIcon } from 'lucide-react'
import * as React from 'react'

import { handleComposerListNavigation } from './composer-list-navigation'
import {
  EnsureComposerTooltipProvider,
  useMenuTooltipSuppression
} from './composer-tooltip-context'

type ProjectSelectorProps = {
  canAddProject: boolean
  disabled?: boolean
  /**
   * `pill` renders the trigger as a bordered chip for placement outside the
   * composer surface; the default ghost treatment belongs inside control rows.
   */
  appearance?: 'ghost' | 'pill'
  onAddProject?: () => Promise<void>
  onProjectSelected?: (project: WorkspaceProject) => void
  onProjectsRefresh?: () => Promise<void>
  projectId?: string | null
  projectLabel?: string | null
  projectPath?: string | null
  projects: WorkspaceProject[]
  side?: 'top' | 'bottom'
}

function compactParentDir(rootPath: string): string {
  const segments = rootPath.replaceAll('\\', '/').split('/').filter(Boolean)
  if (segments.length <= 1) return rootPath
  return segments[segments.length - 2] ?? rootPath
}

const ProjectSelector = React.memo(function ProjectSelector({
  canAddProject,
  disabled = false,
  appearance = 'ghost',
  onAddProject,
  onProjectSelected,
  onProjectsRefresh,
  projectId,
  projectLabel,
  projectPath,
  projects,
  side = 'top'
}: ProjectSelectorProps): React.JSX.Element | null {
  const { clearHighlight, getItemProps, highlightProps } = useGlidingHighlight<HTMLElement>()
  // The open state is owned here so the shared tooltip can be suppressed while
  // a menu is open instead of stacking two floating layers on one trigger.
  const { menuOpen, onMenuOpenChange, tooltipOpen, onTooltipOpenChange } =
    useMenuTooltipSuppression()
  const isPill = appearance === 'pill'
  const canSelectProject = Boolean(canAddProject && onAddProject && onProjectSelected)
  const duplicateNames = React.useMemo(() => {
    const counts = new Map<string, number>()
    for (const project of projects) {
      counts.set(project.name, (counts.get(project.name) ?? 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name))
  }, [projects])
  const refreshProjects = (): void => {
    if (disabled || !canSelectProject || !onProjectsRefresh) return

    void onProjectsRefresh().catch(() => undefined)
  }

  if (!canAddProject && !projectLabel) return null

  const trigger = (
    <Button
      aria-label={
        projectLabel
          ? `Workspace: ${projectLabel}${projectPath ? ` (${projectPath})` : ''}`
          : 'Choose workspace'
      }
      className={
        isPill
          ? 'h-7 max-w-full gap-1.5 rounded-full border border-border-subtle bg-surface-primary/85 px-2.5 text-xs font-normal text-text-secondary hover:border-border-default hover:bg-surface-primary hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary'
          : 'h-7 max-w-full gap-1.5 rounded-lg px-2 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary'
      }
      disabled={disabled}
      ink={false}
      onKeyDown={(event) => {
        if (
          (event.key === 'Enter' || event.key === ' ') &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.nativeEvent.isComposing
        )
          refreshProjects()
      }}
      onPointerDown={refreshProjects}
      type="button"
      variant={isPill ? 'outline' : 'ghost'}
    >
      {projectLabel ? (
        <>
          <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{projectLabel}</span>
          {canSelectProject ? (
            <ChevronDownIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          ) : null}
        </>
      ) : (
        <>
          <FolderPlusIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">Choose workspace</span>
          {canSelectProject ? (
            <ChevronDownIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          ) : null}
        </>
      )}
    </Button>
  )

  const hasTooltip = Boolean(projectPath)
  const triggerWithTooltip = hasTooltip ? (
    <TooltipTrigger asChild>{trigger}</TooltipTrigger>
  ) : (
    trigger
  )

  const menu =
    canSelectProject && onAddProject && onProjectSelected ? (
      <div className="min-w-0 max-w-[18rem]" onKeyDownCapture={handleComposerListNavigation}>
        <SearchPopover
          align="start"
          contentClassName="w-60 max-w-[calc(100vw-2rem)] overflow-visible"
          open={menuOpen}
          onOpenChange={onMenuOpenChange}
          searchLabel="Search workspaces"
          searchPlaceholder="Search workspaces"
          side={side}
          trigger={triggerWithTooltip}
        >
          {({ close, query }) => {
            const normalizedQuery = query.trim().toLocaleLowerCase()
            const visibleProjects = normalizedQuery
              ? projects.filter(({ name, rootPath }) =>
                  [name, rootPath].some((value) =>
                    value.toLocaleLowerCase().includes(normalizedQuery)
                  )
                )
              : projects

            return (
              <>
                {visibleProjects.length ? (
                  <div
                    aria-label="Available workspaces"
                    className="relative max-h-[min(20rem,calc(var(--radix-popover-content-available-height)-5.5rem))] overflow-y-auto p-1.5"
                    onMouseLeave={clearHighlight}
                    role="listbox"
                  >
                    <span
                      {...highlightProps}
                      className={`${highlightProps.className} inset-x-1.5 rounded-md bg-accent`}
                    />
                    {visibleProjects.map((project, index) => {
                      const showParent = duplicateNames.has(project.name)
                      return (
                        <Button
                          {...getItemProps(index)}
                          aria-label={
                            project.available ? project.name : `${project.name}, unavailable`
                          }
                          aria-selected={project.id === projectId}
                          className="relative z-10 h-auto min-h-8 w-full justify-start gap-2 px-2 py-1.5 text-left hover:bg-transparent focus-visible:ring-inset"
                          ink={false}
                          key={project.id}
                          disabled={disabled || !project.available}
                          title={project.rootPath}
                          onClick={() => {
                            if (disabled || !project.available) return
                            onProjectSelected(project)
                            close()
                          }}
                          role="option"
                          type="button"
                          variant="ghost"
                        >
                          <FolderIcon aria-hidden="true" className="size-4 shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">
                              {project.name}
                            </span>
                            {showParent ? (
                              <span className="block truncate text-xs text-muted-foreground">
                                {compactParentDir(project.rootPath)}
                              </span>
                            ) : null}
                            {!project.available && (
                              <span className="block text-xs text-text-secondary">Unavailable</span>
                            )}
                          </span>
                        </Button>
                      )
                    })}
                  </div>
                ) : (
                  <p className="px-3 py-3 text-xs text-muted-foreground">
                    {projects.length
                      ? 'No workspaces match your search.'
                      : 'No workspaces have been added yet.'}
                  </p>
                )}
                <div className="border-t border-border-subtle p-1.5">
                  <Button
                    className="w-full justify-start"
                    disabled={disabled}
                    ink={false}
                    onClick={() => {
                      if (disabled) return
                      close()
                      void onAddProject()
                    }}
                    type="button"
                    variant="ghost"
                  >
                    <FolderPlusIcon aria-hidden="true" />
                    Add workspace
                  </Button>
                </div>
              </>
            )
          }}
        </SearchPopover>
      </div>
    ) : (
      <Popover open={menuOpen} onOpenChange={onMenuOpenChange}>
        <PopoverTrigger asChild>{triggerWithTooltip}</PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-fit min-w-48 max-w-72 p-3"
          seed="project-selector-info"
          side={side}
        >
          <div className="grid gap-1" role="group" aria-label="Workspace">
            <p className="text-sm font-medium text-foreground">{projectLabel}</p>
            {projectPath ? (
              <p className="break-all text-xs text-muted-foreground">{projectPath}</p>
            ) : null}
            <p className="pt-1 text-xs text-muted-foreground">
              This workspace is set for the current conversation.
            </p>
          </div>
        </PopoverContent>
      </Popover>
    )

  if (!hasTooltip) return menu

  return (
    <EnsureComposerTooltipProvider>
      <Tooltip open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
        {menu}
        {menuOpen ? null : (
          <TooltipContent align="start" side={side}>
            {projectPath}
          </TooltipContent>
        )}
      </Tooltip>
    </EnsureComposerTooltipProvider>
  )
})

export { ProjectSelector }
