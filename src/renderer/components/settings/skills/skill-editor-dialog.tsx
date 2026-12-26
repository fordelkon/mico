import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tabs,
  TabsList,
  TabsTrigger
} from '@mico/ui'
import type { SkillSaveResult } from '@shared/ipc/schemas/skill-settings'
import { FolderInput } from 'lucide-react'
import type * as React from 'react'

import { SettingsSegmentedControl } from '../settings-controls'
import { SettingsAlert } from '../settings-shell'
import { SkillEditorFormTab, SkillEditorRawTab } from './skill-editor-form-fields'
import { SkillValidationBanner } from './skill-validation-banner'
import { type SkillEditorMode, TARGET_SOURCE_OPTIONS, useSkillEditor } from './use-skill-editor'

interface SkillEditorDialogProps {
  projectId: string
  mode: SkillEditorMode
  onClose: () => void
  onSaved: (result: SkillSaveResult) => void
}

function SkillEditorDialog({
  projectId,
  mode,
  onClose,
  onSaved
}: SkillEditorDialogProps): React.JSX.Element {
  const editor = useSkillEditor({ projectId, mode, onSaved })

  const dialogTitle =
    mode.kind === 'create'
      ? 'Create skill'
      : mode.kind === 'import'
        ? 'Import skill'
        : editor.editingCopyFromReadOnly
          ? `Edit copy of ${mode.skill.name}`
          : `Edit ${mode.skill.name}`

  const dialogDescription = editor.editingCopyFromReadOnly
    ? 'Saving copies SKILL.md and its supporting files to the selected folder. The original stays read-only.'
    : 'Skills are stored as SKILL.md files and checked for trust, lint rules, and overlaps before saving.'

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !editor.saving) onClose()
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-4 [--dialog-p:1.5rem] sm:max-w-[min(56rem,calc(100vw-3rem))]">
        <DialogHeader className="min-w-0 shrink-0">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
                {dialogTitle}
              </DialogTitle>
              <DialogDescription className="text-xs leading-relaxed text-text-tertiary">
                {dialogDescription}
              </DialogDescription>
            </div>
            {mode.kind !== 'edit'
              ? (['file', 'folder'] as const).map((kind) => (
                  <Button
                    key={kind}
                    disabled={editor.importing || editor.saving}
                    ink={false}
                    onClick={() => void editor.handleImportFromDialog(kind)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <FolderInput aria-hidden="true" className="size-3.5" />
                    {kind === 'folder' ? 'Load folder' : 'Load file'}
                  </Button>
                ))
              : null}
          </div>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4 pr-1">
          {editor.resources.count ? (
            <SettingsAlert role="note" variant="info">
              Saving will copy SKILL.md and {editor.resources.count} supporting{' '}
              {editor.resources.count === 1 ? 'file' : 'files'} from the selected folder. Choose
              Load file to import only the document.
            </SettingsAlert>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <Tabs
              className="flex min-w-0 flex-1 flex-col gap-4"
              ink={false}
              onValueChange={editor.handleTabChange}
              value={editor.tab}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TabsList variant="segmented">
                  <TabsTrigger value="form">Form</TabsTrigger>
                  <TabsTrigger value="raw">Raw SKILL.md</TabsTrigger>
                </TabsList>
                <SettingsSegmentedControl
                  aria-label="Target skill folder"
                  disabled={editor.saving || editor.editingWritableInPlace}
                  onValueChange={(nextSource) => editor.updateFormField('source', nextSource)}
                  options={TARGET_SOURCE_OPTIONS}
                  value={editor.draft.source}
                />
              </div>

              {editor.tabSyncError ? (
                <SettingsAlert role="alert" variant="warning">
                  {editor.tabSyncError}
                </SettingsAlert>
              ) : null}

              <SkillEditorFormTab
                draft={editor.draft}
                effectiveName={editor.effectiveName}
                nameValid={editor.nameValid}
                onUpdateField={editor.updateFormField}
                saving={editor.saving}
              />

              <SkillEditorRawTab
                effectiveName={editor.effectiveName}
                name={editor.draft.name}
                nameValid={editor.nameValid}
                onNameChange={editor.updateRawName}
                onRawChange={editor.handleRawChange}
                rawContent={editor.rawContent}
                saving={editor.saving}
              />
            </Tabs>
          </div>

          <SkillValidationBanner
            validating={editor.validating}
            validation={editor.validation}
            validationError={editor.validationError}
          />

          {editor.saveError ? (
            <SettingsAlert
              action={
                editor.conflictOverwriteReady ? (
                  <Button
                    disabled={editor.saving}
                    ink={false}
                    onClick={() => void editor.submitSave(true)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    Overwrite existing
                  </Button>
                ) : undefined
              }
              variant="destructive"
            >
              {editor.saveError}
            </SettingsAlert>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button
            disabled={editor.saving}
            ink={false}
            onClick={onClose}
            size="sm"
            type="button"
            variant="outline"
          >
            Cancel
          </Button>
          <Button
            disabled={!editor.canSave}
            ink={false}
            onClick={() => void editor.submitSave(false)}
            size="sm"
            type="button"
          >
            {editor.saving
              ? 'Saving…'
              : mode.kind === 'edit' && editor.editingWritableInPlace
                ? 'Save changes'
                : 'Save skill'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { SkillEditorDialog, type SkillEditorMode }
