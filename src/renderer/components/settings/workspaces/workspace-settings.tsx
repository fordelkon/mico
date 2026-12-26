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
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  TooltipProvider
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { PlusIcon } from 'lucide-react'
import * as React from 'react'

import {
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { PinnedReferences } from './pinned-references'
import { useWorkspaceSettings } from './use-workspace-settings'
import { WorkspaceGuidanceSection } from './workspace-guidance-section'
import { WorkspaceProjectRow } from './workspace-project-row'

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

  const visibleProjects = showAllProjects ? projects : projects.slice(0, WORKSPACES_VISIBLE_CAP)
  const hiddenProjectsCount = projects.length - visibleProjects.length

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
                const refCount =
                  workspacePreferences?.projects.find((item) => item.id === project.id)?.references
                    .length ?? 0

                return (
                  <WorkspaceProjectRow
                    busy={busy}
                    isRenaming={renamingId === project.id}
                    key={project.id}
                    onBeginRename={beginRename}
                    onCancelRename={cancelRename}
                    onOpenPinned={setPinProject}
                    onRenameDraftChange={setRenameDraft}
                    onRequestArchive={requestArchive}
                    onReveal={(projectId) => void revealWorkspace(projectId)}
                    onSaveRename={(projectId) => void saveRename(projectId)}
                    onSetDefault={(projectId) => void setDefault(projectId)}
                    project={project}
                    refCount={refCount}
                    renameDraft={renameDraft}
                  />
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

        <WorkspaceGuidanceSection
          error={workspacePrefsError}
          onPatch={patchWorkspacePrefs}
          onReload={reloadWorkspacePrefs}
          preferences={workspacePreferences}
          projects={projects}
          saving={savingWorkspacePrefs}
        />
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
