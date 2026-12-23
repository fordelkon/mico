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
  EmptyMedia,
  EmptyTitle,
  IconTooltipButton,
  Input,
  Spinner,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import {
  Archive,
  BookOpen,
  Check,
  Folder,
  FolderOpen,
  FolderOutput,
  Pencil,
  Pin,
  PlusIcon,
  StarIcon,
  X
} from 'lucide-react'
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
  SettingsPageShell,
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

function WorkspaceSettings(): React.JSX.Element {
  const {
    projects,
    isLoading,
    error,
    renamingId,
    renameDraft,
    archiveProject,
    setRenameDraft,
    beginRename,
    cancelRename,
    requestArchive,
    cancelArchive,
    addProject,
    setDefault,
    revealWorkspace,
    saveRename,
    confirmArchive
  } = useWorkspaceSettings()

  const {
    value: workspacePreferences,
    saving: savingWorkspacePrefs,
    patch: patchWorkspacePrefs
  } = usePreferences('workspace')

  const showHeaderAction = isLoading || projects.length > 0
  const [pinProject, setPinProject] = React.useState<(typeof projects)[number]>()

  const perProjectOverrides = React.useMemo(
    () =>
      projects.filter((project) => {
        const entry = workspacePreferences?.projects.find((item) => item.id === project.id)
        return entry?.discoverGuidance !== undefined
      }).length,
    [projects, workspacePreferences]
  )

  return (
    <>
      <SettingsPageShell
        actions={
          showHeaderAction ? (
            <Button
              className="shrink-0 whitespace-nowrap"
              ink={true}
              onClick={() => void addProject()}
              size="sm"
              type="button"
              variant="default"
            >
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
            <SettingsSectionCard
              aria-label="Workspaces list"
              contentClassName="divide-y divide-border-hairline overflow-hidden rounded-xl"
              padded={false}
            >
              {projects.map((project) => {
                const bookmarkLabel = project.isDefault
                  ? `${project.name} is the default workspace`
                  : `Set ${project.name} as default`
                const showDefaultBadge =
                  project.isDefault && project.name.trim().toLowerCase() !== 'default'
                const refCount =
                  workspacePreferences?.projects.find((item) => item.id === project.id)?.references
                    .length ?? 0

                return (
                  <section
                    className="px-4 py-3.5 transition-colors duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none"
                    key={project.id}
                  >
                    {renamingId === project.id ? (
                      <div className="flex items-center gap-2">
                        <Folder aria-hidden="true" className="size-4 shrink-0 text-brand" />
                        <Input
                          aria-label="Workspace name"
                          autoFocus
                          className="h-8 min-w-0 flex-1"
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
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                aria-label={bookmarkLabel}
                                aria-pressed={project.isDefault}
                                className={
                                  project.isDefault
                                    ? 'shrink-0 rounded-lg text-brand hover:bg-brand-surface hover:text-brand'
                                    : 'shrink-0 rounded-lg text-text-tertiary/60 hover:bg-surface-hover hover:text-brand'
                                }
                                ink={false}
                                onClick={() => {
                                  if (!project.isDefault) void setDefault(project.id)
                                }}
                                size="icon-sm"
                                type="button"
                                variant="ghost"
                              >
                                <StarIcon
                                  aria-hidden="true"
                                  className={
                                    project.isDefault ? 'size-4 fill-brand text-brand' : 'size-4'
                                  }
                                />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent side="top">{bookmarkLabel}</TooltipContent>
                          </Tooltip>
                          <span
                            aria-hidden="true"
                            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-well text-text-secondary"
                          >
                            <Folder className="size-4" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="truncate text-sm font-medium text-text-primary">
                                {project.name}
                              </h3>
                              {showDefaultBadge ? (
                                <Badge
                                  className="border-0 bg-brand-surface font-medium text-brand"
                                  ink={false}
                                  size="sm"
                                  variant="secondary"
                                >
                                  Default
                                </Badge>
                              ) : null}
                              {refCount > 0 ? (
                                <Badge
                                  className="border-border-hairline bg-surface-well font-mono text-[11px] text-text-secondary tabular-nums"
                                  ink={false}
                                  size="sm"
                                  variant="outline"
                                >
                                  {refCount} pinned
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
                          <IconTooltipButton
                            className={
                              refCount > 0
                                ? 'rounded-lg text-brand hover:bg-brand-surface hover:text-brand'
                                : 'rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary'
                            }
                            icon={<Pin aria-hidden="true" className="size-3.5" />}
                            ink={false}
                            label={`Pinned references for ${project.name}`}
                            onClick={() => setPinProject(project)}
                            size="icon-sm"
                            tooltip={
                              refCount > 0
                                ? `Pinned references for ${project.name} (${refCount})`
                                : `Pinned references for ${project.name}`
                            }
                            type="button"
                            variant="ghost"
                          />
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
                          <IconTooltipButton
                            className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                            disabled={project.isDefault}
                            icon={<Archive aria-hidden="true" className="size-3.5" />}
                            ink={false}
                            label={`Archive ${project.name}`}
                            onClick={() => requestArchive(project)}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                          />
                        </div>
                      </div>
                    )}
                  </section>
                )
              })}
            </SettingsSectionCard>
          </TooltipProvider>
        ) : (
          <SettingsSectionCard aria-label="Empty workspaces" padded={false}>
            <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
              <EmptyHeader>
                <EmptyMedia
                  className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                  ink={false}
                  variant="icon"
                >
                  <Folder aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No workspaces yet</EmptyTitle>
                <EmptyDescription>
                  Add a local folder to start a workspace for project conversations and skills.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  className="rounded-lg"
                  ink={true}
                  onClick={() => void addProject()}
                  size="sm"
                  type="button"
                >
                  <PlusIcon aria-hidden="true" />
                  Add Workspace
                </Button>
              </EmptyContent>
            </Empty>
          </SettingsSectionCard>
        )}

        {workspacePreferences ? (
          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            description="Control automatic loading of repository instructions such as AGENTS.md, CLAUDE.md, and DESIGN.md."
            icon={<BookOpen />}
            padded={false}
            title="Workspace context & guidance"
          >
            <SettingsRow
              help="Discover and inject workspace guidance files on new turns."
              title="Auto-load repository guidance"
            >
              <Toggle
                aria-label="Auto-load repository guidance"
                checked={workspacePreferences.discoverGuidance}
                disabled={savingWorkspacePrefs}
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
                summary="Follow global default"
                title="Per-workspace guidance overrides"
              >
                {projects.map((project) => {
                  const savedOverride = workspacePreferences.projects.find(
                    (entry) => entry.id === project.id
                  )?.discoverGuidance
                  const choice: ProjectGuidanceChoice =
                    savedOverride === undefined ? 'inherit' : savedOverride ? 'on' : 'off'
                  return (
                    <SettingsRow help={project.rootPath} key={project.id} title={project.name}>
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
              </SettingsAdvancedDisclosure>
            ) : null}
          </SettingsSectionCard>
        ) : null}
      </SettingsPageShell>
      {pinProject ? (
        <PinnedReferences onClose={() => setPinProject(undefined)} project={pinProject} />
      ) : null}
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) cancelArchive()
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
            <AlertDialogCancel ink={false}>Cancel</AlertDialogCancel>
            <AlertDialogAction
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
