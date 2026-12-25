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
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  Input,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { Archive, Check, FolderOutput, Pencil, Pin, PlusIcon, StarIcon, X } from 'lucide-react'
import * as React from 'react'

import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsCardAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { PinnedReferences } from './pinned-references'
import { withProjectSettings } from './project-options'
import { useWorkspaceSettings } from './use-workspace-settings'

type ProjectGuidanceChoice = 'inherit' | 'on' | 'off'

const PROJECT_GUIDANCE_OPTIONS: readonly SegmentedOption<ProjectGuidanceChoice>[] = [
  { value: 'inherit', label: 'Default' },
  { value: 'on', label: 'Always load' },
  { value: 'off', label: 'Off' }
]

const WORKSPACES_VISIBLE_CAP = 10

function WorkspaceSettings(): React.JSX.Element {
  const {
    projects,
    isLoading,
    busy,
    error,
    renamingId,
    renameDraft,
    archiveProject,
    setRenameDraft,
    beginRename,
    cancelRename,
    requestArchive,
    cancelArchive,
    reload,
    addProject,
    setDefault,
    revealWorkspace,
    saveRename,
    confirmArchive
  } = useWorkspaceSettings()

  const {
    value: workspacePreferences,
    saving: savingWorkspacePrefs,
    error: workspacePrefsError,
    patch: patchWorkspacePrefs,
    reload: reloadWorkspacePrefs
  } = usePreferences('workspace')

  const showHeaderAction = isLoading || projects.length > 0
  const [pinProject, setPinProject] = React.useState<(typeof projects)[number]>()
  const [showAllProjects, setShowAllProjects] = React.useState(false)
  const [showAllOverrides, setShowAllOverrides] = React.useState(false)
  const guidanceToggleId = React.useId()

  const perProjectOverrides = React.useMemo(
    () =>
      projects.filter((project) => {
        const entry = workspacePreferences?.projects.find((item) => item.id === project.id)
        return entry?.discoverGuidance !== undefined
      }).length,
    [projects, workspacePreferences]
  )

  const visibleProjects = showAllProjects ? projects : projects.slice(0, WORKSPACES_VISIBLE_CAP)
  const hiddenProjectsCount = projects.length - visibleProjects.length
  const visibleOverrides = showAllOverrides ? projects : projects.slice(0, WORKSPACES_VISIBLE_CAP)
  const hiddenOverridesCount = projects.length - visibleOverrides.length

  return (
    <>
      <SettingsPageShell
        actions={
          showHeaderAction ? (
            <Button
              className="shrink-0 whitespace-nowrap"
              disabled={busy}
              ink={true}
              onClick={() => void addProject()}
              size="sm"
              type="button"
              variant="default"
            >
              <PlusIcon aria-hidden="true" />
              Add workspace
            </Button>
          ) : undefined
        }
        description="Manage local folders, pinned context references, and repository guidance."
        title="Workspaces"
      >
        {error ? (
          <SettingsAlert
            action={
              !projects.length ? (
                <Button
                  disabled={busy || isLoading}
                  ink={false}
                  onClick={() => void reload()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Retry
                </Button>
              ) : undefined
            }
            variant="destructive"
          >
            {error}
          </SettingsAlert>
        ) : null}
        {isLoading ? (
          <SettingsSectionCard aria-label="Loading workspaces" padded={false}>
            <SettingsRowsSkeleton label="Loading workspaces" />
          </SettingsSectionCard>
        ) : projects.length ? (
          <TooltipProvider delayDuration={350}>
            <SettingsSectionCard
              anchorId="settings-workspaces-list"
              aria-label="Workspaces list"
              contentClassName="divide-y divide-border-hairline overflow-hidden rounded-xl"
              padded={false}
            >
              {visibleProjects.map((project) => {
                const bookmarkLabel = project.isDefault
                  ? `${project.name} is the default workspace`
                  : `Set ${project.name} as default`
                const refCount =
                  workspacePreferences?.projects.find((item) => item.id === project.id)?.references
                    .length ?? 0

                return (
                  <section className="px-4 py-3.5" key={project.id}>
                    {renamingId === project.id ? (
                      <div className="flex items-center gap-2">
                        <Input
                          aria-label="Workspace name"
                          autoFocus
                          className="h-8 min-w-0 flex-1"
                          disabled={busy}
                          ink={false}
                          onChange={(event) => setRenameDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') void saveRename(project.id)
                            if (event.key === 'Escape') cancelRename()
                          }}
                          value={renameDraft}
                        />
                        <IconTooltipButton
                          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                          disabled={busy}
                          icon={<Check aria-hidden="true" className="size-3.5" />}
                          ink={false}
                          label={`Save ${project.name} name`}
                          onClick={() => void saveRename(project.id)}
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
                          onClick={cancelRename}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        />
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
                                className={
                                  project.isDefault ? 'size-4 fill-brand text-brand' : 'size-4'
                                }
                              />
                            }
                            ink={false}
                            label={bookmarkLabel}
                            onClick={() => {
                              if (!project.isDefault) void setDefault(project.id)
                            }}
                            size="icon-sm"
                            tooltip={bookmarkLabel}
                            type="button"
                            variant="ghost"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="truncate text-sm font-medium text-text-primary">
                                {project.name}
                              </h3>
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
                            onClick={() => setPinProject(project)}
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
                            onClick={() => void revealWorkspace(project.id)}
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
                            onClick={() => {
                              beginRename(project)
                            }}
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
                              onClick={() => requestArchive(project)}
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
              })}
              {projects.length > WORKSPACES_VISIBLE_CAP ? (
                <div className="flex justify-center px-4 py-2">
                  <Button
                    ink={false}
                    onClick={() => setShowAllProjects((prev) => !prev)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {showAllProjects ? 'Show less' : `Show more (${hiddenProjectsCount})`}
                  </Button>
                </div>
              ) : null}
            </SettingsSectionCard>
          </TooltipProvider>
        ) : (
          <SettingsSectionCard
            anchorId="settings-workspaces-list"
            aria-label="Empty workspaces"
            padded={false}
          >
            <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
              <EmptyHeader>
                <EmptyTitle>No workspaces yet</EmptyTitle>
                <EmptyDescription>
                  Add a local folder to start a workspace for conversations and skills.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  className="rounded-lg"
                  disabled={busy}
                  ink={true}
                  onClick={() => void addProject()}
                  size="sm"
                  type="button"
                >
                  <PlusIcon aria-hidden="true" />
                  Add workspace
                </Button>
              </EmptyContent>
            </Empty>
          </SettingsSectionCard>
        )}

        {workspacePreferences || workspacePrefsError ? (
          <SettingsSectionCard
            anchorId="settings-workspaces-guidance"
            contentClassName={workspacePreferences ? settingsRowListClass : undefined}
            padded={false}
            title="Workspace guidance"
          >
            {workspacePrefsError ? (
              <SettingsCardAlert
                action={
                  !workspacePreferences ? (
                    <Button
                      ink={false}
                      onClick={reloadWorkspacePrefs}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      Retry
                    </Button>
                  ) : undefined
                }
              >
                {workspacePrefsError}
              </SettingsCardAlert>
            ) : null}
            {workspacePreferences ? (
              <>
                <SettingsRow
                  help="Discover and include repository guidance files such as AGENTS.md, CLAUDE.md, and DESIGN.md on new turns."
                  htmlFor={guidanceToggleId}
                  title="Auto-load repository guidance"
                >
                  <Toggle
                    aria-label="Auto-load repository guidance"
                    checked={workspacePreferences.discoverGuidance}
                    disabled={savingWorkspacePrefs}
                    id={guidanceToggleId}
                    ink={false}
                    onCheckedChange={(discoverGuidance) =>
                      void patchWorkspacePrefs({ discoverGuidance })
                    }
                  />
                </SettingsRow>
                {projects.length > 0 ? (
                  <SettingsAdvancedDisclosure
                    customizedCount={perProjectOverrides}
                    onReset={() => {
                      void patchWorkspacePrefs((current) => ({
                        projects: current.projects
                          .map((entry) => ({
                            id: entry.id,
                            references: entry.references,
                            git: entry.git
                          }))
                          .filter((entry) => Boolean(entry.git) || entry.references.length > 0)
                      }))
                    }}
                    resetDisabled={savingWorkspacePrefs}
                    resetLabel="Reset overrides"
                    title="Per-workspace overrides"
                  >
                    {visibleOverrides.map((project) => {
                      const savedOverride = workspacePreferences.projects.find(
                        (entry) => entry.id === project.id
                      )?.discoverGuidance
                      const choice: ProjectGuidanceChoice =
                        savedOverride === undefined ? 'inherit' : savedOverride ? 'on' : 'off'
                      return (
                        <SettingsRow
                          help={<span className="font-mono">{project.rootPath}</span>}
                          key={project.id}
                          title={project.name}
                        >
                          <SettingsSegmentedControl
                            aria-label={`Guidance discovery for ${project.name}`}
                            disabled={savingWorkspacePrefs}
                            onValueChange={(nextChoice) => {
                              const discoverGuidance =
                                nextChoice === 'inherit' ? undefined : nextChoice === 'on'
                              void patchWorkspacePrefs((current) => ({
                                projects: withProjectSettings(current, project.id, {
                                  discoverGuidance
                                }).projects
                              }))
                            }}
                            options={PROJECT_GUIDANCE_OPTIONS}
                            value={choice}
                          />
                        </SettingsRow>
                      )
                    })}
                    {projects.length > WORKSPACES_VISIBLE_CAP ? (
                      <div className="flex justify-center px-4 py-2">
                        <Button
                          ink={false}
                          onClick={() => setShowAllOverrides((prev) => !prev)}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {showAllOverrides ? 'Show less' : `Show more (${hiddenOverridesCount})`}
                        </Button>
                      </div>
                    ) : null}
                  </SettingsAdvancedDisclosure>
                ) : null}
              </>
            ) : null}
          </SettingsSectionCard>
        ) : null}
      </SettingsPageShell>
      {pinProject ? (
        <PinnedReferences onClose={() => setPinProject(undefined)} project={pinProject} />
      ) : null}
      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !busy) cancelArchive()
        }}
        open={archiveProject !== null}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive {archiveProject?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes it from new-chat selection. Existing chats retain their saved folder.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} ink={false}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              ink={false}
              onClick={() => void confirmArchive()}
              variant="destructive"
            >
              Archive workspace
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export { WorkspaceSettings }
