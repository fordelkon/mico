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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconTooltipButton,
  RadioSelect,
  TooltipProvider
} from '@mico/ui'
import { FileCode2, FolderOpen, Plus, RefreshCw, Upload } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsPageShell } from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { SkillCatalogSection, SkillDiagnosticsCard } from './skill-catalog-section'
import { SkillDetailDialog } from './skill-detail-dialog'
import { SkillEditorDialog } from './skill-editor-dialog'
import { isBlockedByTrustPolicy, sourceLabels } from './skill-presentation'
import { SkillPolicyCard, SkillSourcesCard } from './skill-sources-card'
import { useSkillsSettings } from './use-skills-settings'

function SkillsSettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const state = useSkillsSettings(initialProjectId)

  const workspaceSelectOptions = React.useMemo(
    () =>
      projectOptions([...state.projects])
        .slice(1)
        .map((option) => ({
          value: option.value,
          label: <span className="block max-w-40 truncate">{option.label}</span>
        })),
    [state.projects]
  )

  return (
    <>
      <SettingsPageShell
        actions={
          <TooltipProvider delayDuration={350}>
            <div className="flex flex-wrap items-center gap-2">
              {state.activeProject && workspaceSelectOptions.length > 1 ? (
                <RadioSelect
                  align="end"
                  aria-label="Skills workspace"
                  ink={false}
                  onValueChange={state.selectWorkspace}
                  options={workspaceSelectOptions}
                  value={state.activeProject.id}
                />
              ) : state.activeProject ? (
                <Badge className="max-w-36 truncate" ink={false} variant="outline">
                  {state.activeProject.name}
                </Badge>
              ) : null}
              <Button
                disabled={!state.projectId}
                ink={false}
                onClick={state.openCreateEditor}
                size="sm"
                type="button"
              >
                <Plus aria-hidden="true" className="size-3.5" />
                Create skill
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    disabled={!state.projectId}
                    ink={false}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <Upload aria-hidden="true" className="size-3.5" />
                    Import
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" ink={false}>
                  <DropdownMenuItem onSelect={() => void state.handleImportFromDialog('file')}>
                    <FolderOpen aria-hidden="true" />
                    Import Markdown file…
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void state.handleImportFromDialog('folder')}>
                    <FolderOpen aria-hidden="true" className="size-3.5" />
                    Import skill folder…
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={state.openPasteEditor}>
                    <FileCode2 aria-hidden="true" />
                    Paste Markdown…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                disabled={!state.projectId}
                ink={false}
                onClick={state.handleOpenDefaultFolder}
                size="sm"
                type="button"
                variant="outline"
              >
                <FolderOpen aria-hidden="true" className="size-3.5" />
                Open folder
              </Button>
              <IconTooltipButton
                disabled={!state.currentWorkspaces}
                icon={
                  <RefreshCw
                    aria-hidden="true"
                    className={state.isRefreshing ? 'size-4 animate-spin' : 'size-4'}
                  />
                }
                ink={false}
                label="Refresh"
                onClick={state.refresh}
                size="icon-sm"
                tooltip="Refresh skills"
                type="button"
                variant="outline"
              />
            </div>
          </TooltipProvider>
        }
        description="Create, import, and govern reusable skills across workspace and user folders."
        title="Skills"
      >
        {state.error ? (
          <SettingsAlert
            action={
              <Button ink={false} onClick={state.reload} size="sm" type="button" variant="outline">
                Reload preferences
              </Button>
            }
          >
            {state.error}
          </SettingsAlert>
        ) : null}

        {state.actionError ? (
          <SettingsAlert
            action={
              <Button
                ink={false}
                onClick={() => state.setActionError(null)}
                size="xs"
                type="button"
                variant="outline"
              >
                Dismiss
              </Button>
            }
            variant="destructive"
          >
            {state.actionError}
          </SettingsAlert>
        ) : null}

        {state.value ? (
          <SkillPolicyCard onUpdate={state.update} saving={state.saving} value={state.value} />
        ) : null}

        {state.value ? (
          <SkillSourcesCard
            disabledSources={state.value.disabledSources}
            onOpenFolder={state.handleOpenSourceFolder}
            onToggle={state.toggleSource}
            projectId={state.projectId}
            saving={state.saving}
            sourceInfos={state.sourceInfos}
          />
        ) : null}

        <SkillCatalogSection
          allSkillsCount={state.allSkills.length}
          collapsedSources={state.collapsedSources}
          current={state.current}
          currentWorkspaces={state.currentWorkspaces}
          editableSkills={state.editable}
          editingSkillId={state.editingSkillId}
          effectiveSourceFilter={state.effectiveSourceFilter}
          enabledVisibleCount={state.enabledVisibleCount}
          expandedInlineSet={state.expandedInlineSet}
          groups={state.groups}
          hasActiveFilters={state.hasActiveFilters}
          inlineContent={state.inlineContent}
          onChangeAll={state.changeAll}
          onEdit={(skill) => void state.handleEditSkill(skill)}
          onInspect={state.inspectSkill}
          onOpenCreate={state.openCreateEditor}
          onQueryChange={state.setQuery}
          onRefresh={state.refresh}
          onRequestDelete={(skill) => state.setDeleteTarget(skill)}
          onResetFilters={state.resetFilters}
          onRetryInlineContent={state.loadInlineDocument}
          onReveal={state.handleRevealSkill}
          onSetSourceCollapsed={state.setSourceCollapsed}
          onSourceFilterChange={state.setSourceFilter}
          onStatusFilterChange={state.setStatusFilter}
          onToggleInlineContent={state.handleToggleInlineContent}
          preferences={state.value}
          projectId={state.projectId}
          query={state.query}
          saving={state.saving}
          searchInputRef={state.searchInputRef}
          skills={state.skills}
          sourceCounts={state.sourceCounts}
          sourcesWithSkills={state.sourcesWithSkills}
          statusFilter={state.statusFilter}
          statusPills={state.statusPills}
          update={state.update}
          visibleCount={state.visible.length}
        />

        {state.current?.catalog?.diagnostics.length ? (
          <SkillDiagnosticsCard diagnostics={state.current.catalog.diagnostics} />
        ) : null}
      </SettingsPageShell>

      {state.selectedSkill && state.projectId ? (
        <SkillDetailDialog
          disabled={Boolean(
            state.value?.disabledSources.includes(state.selectedSkill.source) ||
              state.value?.disabledSkills.includes(state.selectedSkill.id)
          )}
          key={`${state.projectId}:${state.selectedSkill.id}`}
          modelBlocked={isBlockedByTrustPolicy(
            state.selectedSkill.trustGrade,
            state.value?.trustPolicy ?? 'reject-only'
          )}
          onClose={state.clearSelection}
          onCloseAutoFocus={state.restoreFocus}
          onEdit={(skill, document) => void state.handleEditSkill(skill, document)}
          onReveal={state.handleRevealSkill}
          projectId={state.projectId}
          skill={state.selectedSkill}
        />
      ) : null}

      {state.editorMode && state.projectId ? (
        <SkillEditorDialog
          key={`${state.projectId}:${state.editorMode.kind}:${state.editorMode.kind === 'edit' ? state.editorMode.skill.id : state.editorMode.kind === 'import' ? (state.editorMode.initialName ?? 'paste') : 'new'}`}
          mode={state.editorMode}
          onClose={state.closeEditor}
          onSaved={({ skillId }) => state.handleSkillSaved(skillId)}
          projectId={state.projectId}
        />
      ) : null}

      <AlertDialog
        open={Boolean(state.deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !state.deleting) state.setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete skill</AlertDialogTitle>
            <AlertDialogDescription>
              {state.deleteTarget
                ? `Remove "${state.deleteTarget.name}" from ${sourceLabels[state.deleteTarget.source]}? This deletes SKILL.md and keeps supporting files on disk.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={state.deleting} ink={false}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={state.deleting}
              ink={false}
              onClick={(event) => {
                event.preventDefault()
                void state.handleConfirmDelete()
              }}
              variant="destructive"
            >
              {state.deleting ? 'Deleting…' : 'Delete skill'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export { SkillsSettings }
