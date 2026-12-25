import { type SkillCatalog, SkillNameSchema } from '@mico/coding-agent/contracts'
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  Toggle
} from '@mico/ui'
import type {
  SkillSaveResult,
  SkillValidationResult,
  SkillWritableSource
} from '@shared/ipc/schemas/skill-settings'
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FolderInput,
  Loader2,
  ShieldAlert
} from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { SettingsAlert } from '../settings-shell'
import {
  createEmptySkillFormDraft,
  EXCEPTION_TRUST_BADGE,
  isWritableSource,
  parseMarkdownToSkillForm,
  serializeSkillFormToMarkdown,
  updateSkillMarkdownField,
  type SkillFormDraft
} from './skill-presentation'

type SkillEditorMode =
  | {
      kind: 'create'
      initialSource?: SkillWritableSource
    }
  | {
      kind: 'edit'
      skill: SkillCatalog['skills'][number]
      initialContent: string
    }
  | {
      kind: 'import'
      importToken?: string
      resourceCount?: number
      initialName?: string
      initialContent?: string
      initialSource?: SkillWritableSource
      initialValidation?: SkillValidationResult
      initialTab?: 'form' | 'raw'
    }

interface SkillEditorDialogProps {
  projectId: string
  mode: SkillEditorMode
  onClose: () => void
  onSaved: (result: SkillSaveResult) => void
}

const TARGET_SOURCE_OPTIONS: readonly SegmentedOption<SkillWritableSource>[] = [
  { value: 'project-agents', label: 'Workspace (.agents/skills)' },
  { value: 'user-agents', label: 'User (~/.agents/skills)' }
]

const VALIDATION_DEBOUNCE_MS = 250

interface InitialEditorState {
  readonly draft: SkillFormDraft
  readonly rawContent: string
  readonly tab: 'form' | 'raw'
  readonly validation: SkillValidationResult | null
}

interface ValidationSnapshot {
  readonly key: string
  readonly result?: SkillValidationResult
  readonly error?: string
}

function buildInitialState(mode: SkillEditorMode): InitialEditorState {
  if (mode.kind === 'create') {
    const draft = createEmptySkillFormDraft(mode.initialSource ?? 'project-agents')
    return {
      draft,
      rawContent: serializeSkillFormToMarkdown(draft),
      tab: 'form',
      validation: null
    }
  }
  if (mode.kind === 'edit') {
    const targetSource: SkillWritableSource = isWritableSource(mode.skill.source)
      ? mode.skill.source
      : 'project-agents'
    const parsed = parseMarkdownToSkillForm(mode.initialContent, mode.skill.name, targetSource)
    if (parsed) {
      return {
        draft: parsed,
        rawContent: mode.initialContent,
        tab: 'form',
        validation: null
      }
    }
    return {
      draft: {
        ...createEmptySkillFormDraft(targetSource),
        name: mode.skill.name,
        description: mode.skill.description,
        domain: mode.skill.domain ?? '',
        tags: mode.skill.tags?.join(', ') ?? '',
        whenToUse: mode.skill.whenToUse ?? '',
        whenNotToUse: mode.skill.whenNotToUse ?? '',
        excludes: mode.skill.excludes?.join(', ') ?? '',
        userInvocable: mode.skill.userInvocable,
        disableModelInvocation: mode.skill.disableModelInvocation
      },
      rawContent: mode.initialContent,
      tab: 'raw',
      validation: null
    }
  }

  const targetSource = mode.initialSource ?? 'project-agents'
  const initialContent = mode.initialContent ?? ''
  const initialName = mode.initialName ?? ''
  if (initialContent) {
    const parsed = parseMarkdownToSkillForm(initialContent, initialName, targetSource)
    return {
      draft: parsed ?? { ...createEmptySkillFormDraft(targetSource), name: initialName },
      rawContent: initialContent,
      tab: mode.initialTab ?? (parsed ? 'form' : 'raw'),
      validation: mode.initialValidation ?? null
    }
  }
  const empty = createEmptySkillFormDraft(targetSource)
  return {
    draft: empty,
    rawContent: '',
    tab: mode.initialTab ?? 'raw',
    validation: mode.initialValidation ?? null
  }
}

function SkillEditorDialog({
  projectId,
  mode,
  onClose,
  onSaved
}: SkillEditorDialogProps): React.JSX.Element {
  const initial = React.useMemo(() => buildInitialState(mode), [mode])
  const initialKey = `${initial.draft.name.trim()}\0${initial.rawContent}`
  const [tab, setTab] = React.useState<'form' | 'raw'>(initial.tab)
  const [draft, setDraft] = React.useState<SkillFormDraft>(initial.draft)
  const [rawContent, setRawContent] = React.useState<string>(initial.rawContent)
  const [tabSyncError, setTabSyncError] = React.useState<string | null>(null)
  const [validationSnapshot, setValidationSnapshot] = React.useState<ValidationSnapshot | null>(
    () => (initial.validation ? { key: initialKey, result: initial.validation } : null)
  )
  const [saving, setSaving] = React.useState(false)
  const [importing, setImporting] = React.useState(false)
  const [resources, setResources] = React.useState(() =>
    mode.kind === 'import'
      ? { importToken: mode.importToken, count: mode.resourceCount }
      : { importToken: undefined, count: undefined }
  )
  const [saveError, setSaveError] = React.useState<string | null>(null)
  const [conflictOverwriteReady, setConflictOverwriteReady] = React.useState(false)

  const editingWritableInPlace = mode.kind === 'edit' && isWritableSource(mode.skill.source)
  const editingCopyFromReadOnly = mode.kind === 'edit' && !isWritableSource(mode.skill.source)
  const previousSkillId = editingWritableInPlace ? mode.skill.id : undefined

  const effectiveName = draft.name.trim()
  const nameValid = SkillNameSchema.safeParse(effectiveName).success
  const hasContent = rawContent.trim().length > 0
  const validationKey = `${effectiveName}\0${rawContent}`
  const currentValidation =
    hasContent && validationSnapshot?.key === validationKey ? validationSnapshot : null
  const validation = currentValidation?.result ?? null
  const validationError = currentValidation?.error ?? null
  const validating = hasContent && currentValidation === null

  React.useEffect(() => {
    if (!hasContent || validationSnapshot?.key === validationKey) {
      return
    }
    let active = true
    const timer = window.setTimeout(() => {
      void window.api.skills
        .validate({
          projectId,
          name: effectiveName,
          content: rawContent,
          excludeSkillId: previousSkillId
        })
        .then(
          (result) => {
            if (active) setValidationSnapshot({ key: validationKey, result })
          },
          (error) => {
            if (active)
              setValidationSnapshot({
                key: validationKey,
                error: cleanIpcMessage(error, 'Could not validate SKILL.md.')
              })
          }
        )
    }, VALIDATION_DEBOUNCE_MS)

    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [
    effectiveName,
    hasContent,
    previousSkillId,
    projectId,
    rawContent,
    validationKey,
    validationSnapshot?.key
  ])

  const updateFormField = <K extends keyof SkillFormDraft>(
    key: K,
    nextValue: SkillFormDraft[K]
  ): void => {
    setSaveError(null)
    setConflictOverwriteReady(false)
    setTabSyncError(null)
    const next: SkillFormDraft = { ...draft, [key]: nextValue }
    setDraft(next)
    setRawContent(updateSkillMarkdownField(rawContent, next, key))
  }

  const handleRawChange = (nextRaw: string): void => {
    setSaveError(null)
    setConflictOverwriteReady(false)
    setTabSyncError(null)
    setRawContent(nextRaw)
    const parsed = parseMarkdownToSkillForm(nextRaw, draft.name, draft.source)
    if (parsed) {
      setDraft(parsed)
    }
  }

  const handleTabChange = (nextTab: string): void => {
    if (nextTab !== 'form' && nextTab !== 'raw') return
    if (nextTab === 'form' && tab === 'raw') {
      if (rawContent.trim().length === 0) {
        setTabSyncError(null)
        setTab('form')
        return
      }
      const parsed = parseMarkdownToSkillForm(rawContent, draft.name, draft.source)
      if (!parsed) {
        setTabSyncError(
          'Fix the YAML frontmatter in Raw SKILL.md before switching to the Form view.'
        )
        return
      }
      setDraft(parsed)
      setTabSyncError(null)
    }
    setTab(nextTab)
  }

  const handleImportFromDialog = async (kind: 'file' | 'folder'): Promise<void> => {
    setImporting(true)
    setSaveError(null)
    setConflictOverwriteReady(false)
    setTabSyncError(null)
    try {
      const preview = await window.api.skills.importFromDialog({ projectId, kind })
      if (!preview) return
      setResources({ importToken: preview.importToken, count: preview.resourceCount })
      const parsed = parseMarkdownToSkillForm(preview.content, preview.name, draft.source)
      const nextName = parsed ? preview.name || parsed.name : preview.name
      setValidationSnapshot({
        key: `${nextName.trim()}\0${preview.content}`,
        result: preview.validation
      })
      setRawContent(preview.content)
      if (parsed) {
        setDraft({ ...parsed, name: nextName })
      } else {
        setDraft((prev) => ({ ...prev, name: nextName }))
        setTab('raw')
      }
    } catch (error) {
      setSaveError(cleanIpcMessage(error, 'Could not load the selected skill file.'))
    } finally {
      setImporting(false)
    }
  }

  const submitSave = async (overwrite: boolean): Promise<void> => {
    if (!nameValid || !rawContent.trim()) return
    setSaving(true)
    setSaveError(null)
    setConflictOverwriteReady(false)
    try {
      const result = await window.api.skills.save({
        projectId,
        source: draft.source,
        name: effectiveName,
        content: rawContent,
        overwrite,
        importToken: resources.importToken,
        copySkillId: editingCopyFromReadOnly ? mode.skill.id : undefined,
        previousContent: mode.kind === 'edit' ? mode.initialContent : undefined,
        previousSkillId
      })
      onSaved(result)
    } catch (error) {
      const cleaned = cleanIpcMessage(error, 'Could not save skill.')
      setSaveError(cleaned)
      if (/already exists/i.test(cleaned)) {
        setConflictOverwriteReady(true)
      }
    } finally {
      setSaving(false)
    }
  }

  const canSave =
    !importing &&
    !saving &&
    !validating &&
    nameValid &&
    rawContent.trim().length > 0 &&
    Boolean(validation?.valid)

  const dialogTitle =
    mode.kind === 'create'
      ? 'Create skill'
      : mode.kind === 'import'
        ? 'Import skill'
        : editingCopyFromReadOnly
          ? `Edit copy of ${mode.skill.name}`
          : `Edit ${mode.skill.name}`

  const dialogDescription = editingCopyFromReadOnly
    ? 'Saving copies SKILL.md and its supporting files to the selected folder. The original stays read-only.'
    : 'Skills are stored as SKILL.md files and checked for trust, lint rules, and overlaps before saving.'

  const trustMeta =
    validation && validation.trustGrade !== 'SAFE'
      ? EXCEPTION_TRUST_BADGE[validation.trustGrade]
      : undefined
  const blockingLintCount =
    validation?.lintWarnings.filter((warning) => warning.severity === 'error').length ?? 0

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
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
                    disabled={importing || saving}
                    ink={false}
                    onClick={() => void handleImportFromDialog(kind)}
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
          {resources.count ? (
            <SettingsAlert role="note" variant="info">
              Saving will copy SKILL.md and {resources.count} supporting{' '}
              {resources.count === 1 ? 'file' : 'files'} from the selected folder. Choose Load file
              to import only the document.
            </SettingsAlert>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Tabs
              className="flex min-w-0 flex-1 flex-col gap-4"
              ink={false}
              onValueChange={handleTabChange}
              value={tab}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TabsList variant="segmented">
                  <TabsTrigger value="form">Form</TabsTrigger>
                  <TabsTrigger value="raw">Raw SKILL.md</TabsTrigger>
                </TabsList>
                <SettingsSegmentedControl
                  aria-label="Target skill folder"
                  disabled={saving || editingWritableInPlace}
                  onValueChange={(nextSource) => updateFormField('source', nextSource)}
                  options={TARGET_SOURCE_OPTIONS}
                  value={draft.source}
                />
              </div>

              {tabSyncError ? (
                <SettingsAlert role="alert" variant="warning">
                  {tabSyncError}
                </SettingsAlert>
              ) : null}

              <TabsContent className="space-y-4 outline-none" value="form">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      className="block text-xs font-medium text-text-primary"
                      htmlFor="skill-editor-name"
                    >
                      Name
                    </label>
                    <Input
                      aria-invalid={effectiveName.length > 0 && !nameValid}
                      disabled={saving}
                      id="skill-editor-name"
                      ink={false}
                      onChange={(event) => updateFormField('name', event.target.value)}
                      placeholder="e.g. sql-migration-review"
                      value={draft.name}
                    />
                    <p className="text-[11px] text-text-tertiary">
                      Lowercase letters, digits, dots, underscores, or hyphens (1–64 chars).
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      className="block text-xs font-medium text-text-primary"
                      htmlFor="skill-editor-domain"
                    >
                      Domain <span className="font-normal text-text-tertiary">(optional)</span>
                    </label>
                    <Input
                      disabled={saving}
                      id="skill-editor-domain"
                      ink={false}
                      onChange={(event) => updateFormField('domain', event.target.value)}
                      placeholder="e.g. database, frontend, security"
                      value={draft.domain}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    className="block text-xs font-medium text-text-primary"
                    htmlFor="skill-editor-description"
                  >
                    Description
                  </label>
                  <Textarea
                    className="min-h-16 text-sm"
                    disabled={saving}
                    id="skill-editor-description"
                    ink={false}
                    onChange={(event) => updateFormField('description', event.target.value)}
                    placeholder="Use when reviewing SQL schema migrations. Do not use for CSS or frontend UI changes."
                    rows={2}
                    value={draft.description}
                  />
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      className="block text-xs font-medium text-text-primary"
                      htmlFor="skill-editor-tags"
                    >
                      Tags <span className="font-normal text-text-tertiary">(comma-separated)</span>
                    </label>
                    <Input
                      disabled={saving}
                      id="skill-editor-tags"
                      ink={false}
                      onChange={(event) => updateFormField('tags', event.target.value)}
                      placeholder="sql, migrations, postgres"
                      value={draft.tags}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      className="block text-xs font-medium text-text-primary"
                      htmlFor="skill-editor-excludes"
                    >
                      Excludes{' '}
                      <span className="font-normal text-text-tertiary">(comma-separated)</span>
                    </label>
                    <Input
                      disabled={saving}
                      id="skill-editor-excludes"
                      ink={false}
                      onChange={(event) => updateFormField('excludes', event.target.value)}
                      placeholder="frontend styling, unit test mocking"
                      value={draft.excludes}
                    />
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      className="block text-xs font-medium text-text-primary"
                      htmlFor="skill-editor-when-to-use"
                    >
                      When to use <span className="font-normal text-text-tertiary">(optional)</span>
                    </label>
                    <Input
                      disabled={saving}
                      id="skill-editor-when-to-use"
                      ink={false}
                      onChange={(event) => updateFormField('whenToUse', event.target.value)}
                      placeholder="When editing migration files or schema SQL"
                      value={draft.whenToUse}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      className="block text-xs font-medium text-text-primary"
                      htmlFor="skill-editor-when-not-to-use"
                    >
                      When not to use{' '}
                      <span className="font-normal text-text-tertiary">(optional)</span>
                    </label>
                    <Input
                      disabled={saving}
                      id="skill-editor-when-not-to-use"
                      ink={false}
                      onChange={(event) => updateFormField('whenNotToUse', event.target.value)}
                      placeholder="Do not use for runtime ORM queries"
                      value={draft.whenNotToUse}
                    />
                  </div>
                </div>

                <div className="grid gap-2.5 rounded-xl border border-border-hairline bg-surface-well/55 p-3 sm:grid-cols-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <label
                        className="cursor-pointer text-xs font-medium text-text-primary"
                        htmlFor="skill-editor-user-invocable"
                      >
                        User invocable ($skill)
                      </label>
                      <p className="text-[11px] text-text-tertiary">
                        Show in the composer $ skill picker.
                      </p>
                    </div>
                    <Toggle
                      aria-label="User invocable ($skill)"
                      checked={draft.userInvocable}
                      disabled={saving}
                      id="skill-editor-user-invocable"
                      ink={false}
                      onCheckedChange={(checked) => updateFormField('userInvocable', checked)}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <label
                        className="cursor-pointer text-xs font-medium text-text-primary"
                        htmlFor="skill-editor-manual-only"
                      >
                        Manual only
                      </label>
                      <p className="text-[11px] text-text-tertiary">
                        Disable automatic model invocation.
                      </p>
                    </div>
                    <Toggle
                      aria-label="Manual only (disable model auto-invocation)"
                      checked={draft.disableModelInvocation}
                      disabled={saving}
                      id="skill-editor-manual-only"
                      ink={false}
                      onCheckedChange={(checked) =>
                        updateFormField('disableModelInvocation', checked)
                      }
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    className="block text-xs font-medium text-text-primary"
                    htmlFor="skill-editor-body"
                  >
                    Instructions (Markdown)
                  </label>
                  <Textarea
                    className="min-h-40 font-mono text-xs leading-relaxed"
                    disabled={saving}
                    id="skill-editor-body"
                    ink={false}
                    onChange={(event) => updateFormField('body', event.target.value)}
                    placeholder={'# Steps\n\n1. Inspect changed files.\n2. Verify rollback safety.'}
                    rows={8}
                    value={draft.body}
                  />
                </div>
              </TabsContent>

              <TabsContent className="space-y-3 outline-none" value="raw">
                <div className="space-y-1.5">
                  <label
                    className="block text-xs font-medium text-text-primary"
                    htmlFor="skill-editor-raw-name"
                  >
                    Folder &amp; skill name
                  </label>
                  <Input
                    aria-invalid={effectiveName.length > 0 && !nameValid}
                    disabled={saving}
                    id="skill-editor-raw-name"
                    ink={false}
                    onChange={(event) => {
                      const nextName = event.target.value
                      setSaveError(null)
                      setConflictOverwriteReady(false)
                      setDraft((prev) => ({ ...prev, name: nextName }))
                    }}
                    placeholder="e.g. sql-migration-review"
                    value={draft.name}
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    className="block text-xs font-medium text-text-primary"
                    htmlFor="skill-editor-raw-content"
                  >
                    Raw SKILL.md
                  </label>
                  <Textarea
                    aria-label="Raw SKILL.md"
                    className="min-h-72 font-mono text-xs leading-6"
                    disabled={saving}
                    id="skill-editor-raw-content"
                    ink={false}
                    onChange={(event) => handleRawChange(event.target.value)}
                    placeholder={
                      '---\nname: my-skill\ndescription: Use when ... Do not use for ...\n---\n# Instructions\n'
                    }
                    rows={14}
                    spellCheck={false}
                    value={rawContent}
                  />
                </div>
              </TabsContent>
            </Tabs>
          </div>

          <div
            aria-live="polite"
            className="rounded-xl border border-border-hairline bg-surface-well/55 p-3.5 text-xs"
            data-slot="skill-validation-banner"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium text-text-primary">
                {validating ? (
                  <>
                    <Loader2
                      aria-hidden="true"
                      className="size-3.5 animate-spin text-text-tertiary"
                    />
                    <span>Validating SKILL.md…</span>
                  </>
                ) : validationError ? (
                  <>
                    <AlertCircle aria-hidden="true" className="size-3.5 text-destructive" />
                    <span className="text-destructive">{validationError}</span>
                  </>
                ) : !validation ? (
                  <span className="text-text-tertiary">
                    Enter a name and SKILL.md content to run live trust, lint, and overlap checks.
                  </span>
                ) : validation.valid ? (
                  <>
                    <CheckCircle2 aria-hidden="true" className="size-3.5 text-success" />
                    <span>Ready to save</span>
                  </>
                ) : (
                  <>
                    <ShieldAlert aria-hidden="true" className="size-3.5 text-destructive" />
                    <span className="text-destructive">Save blocked by validation checks</span>
                  </>
                )}
              </div>
              {validation ? (
                <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                  {trustMeta ? (
                    <Badge ink={false} size="sm" variant={trustMeta.variant}>
                      {trustMeta.label}
                    </Badge>
                  ) : (
                    <Badge ink={false} size="sm" variant="success">
                      Safe
                    </Badge>
                  )}
                  <span className="text-text-tertiary">{validation.bodyLines} lines</span>
                </div>
              ) : null}
            </div>

            {validation ? (
              <div className="mt-2.5 space-y-2 text-text-secondary">
                {validation.parseError ? (
                  <div className="flex items-start gap-1.5 text-destructive">
                    <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    <span className="wrap-anywhere">{validation.parseError}</span>
                  </div>
                ) : null}
                {validation.safetyError ? (
                  <div className="flex items-start gap-1.5 text-destructive">
                    <ShieldAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    <span className="wrap-anywhere">{validation.safetyError}</span>
                  </div>
                ) : null}
                {validation.trustFindings.length > 0 ? (
                  <ul className="space-y-1">
                    {validation.trustFindings.map((finding, index) => (
                      <li
                        className="flex flex-wrap items-baseline gap-1.5"
                        key={`${finding.rule}:${index}`}
                      >
                        <Badge
                          ink={false}
                          size="sm"
                          variant={finding.severity === 'CAUTION' ? 'warning' : 'destructive'}
                        >
                          {finding.rule}
                        </Badge>
                        <span className="wrap-anywhere">{finding.message}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {validation.lintWarnings.length > 0 ? (
                  <ul className="space-y-1">
                    {validation.lintWarnings.map((warning, index) => (
                      <li
                        className="flex flex-wrap items-baseline gap-1.5"
                        key={`${warning.rule}:${index}`}
                      >
                        <Badge
                          ink={false}
                          size="sm"
                          variant={warning.severity === 'error' ? 'destructive' : 'warning'}
                        >
                          {warning.rule}
                        </Badge>
                        <span className="wrap-anywhere">{warning.message}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {validation.collisions.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 text-warning">
                    <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
                    <span>
                      Similar to:{' '}
                      {validation.collisions
                        .map(
                          (item) => `${item.otherSkillName} (${Math.round(item.similarity * 100)}%)`
                        )
                        .join(', ')}
                    </span>
                  </div>
                ) : null}
                {!validation.valid &&
                !validation.parseError &&
                !validation.safetyError &&
                validation.trustGrade === 'REJECT' ? (
                  <p className="text-destructive">
                    Remove rejected patterns above before saving this skill.
                  </p>
                ) : null}
                {blockingLintCount > 0 ? (
                  <p className="text-destructive">
                    Resolve {blockingLintCount} lint {blockingLintCount === 1 ? 'error' : 'errors'}{' '}
                    above before saving.
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

          {saveError ? (
            <SettingsAlert
              action={
                conflictOverwriteReady ? (
                  <Button
                    disabled={saving}
                    ink={false}
                    onClick={() => void submitSave(true)}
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
              {saveError}
            </SettingsAlert>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button
            disabled={saving}
            ink={false}
            onClick={onClose}
            size="sm"
            type="button"
            variant="outline"
          >
            Cancel
          </Button>
          <Button
            disabled={!canSave}
            ink={false}
            onClick={() => void submitSave(false)}
            size="sm"
            type="button"
          >
            {saving
              ? 'Saving…'
              : mode.kind === 'edit' && editingWritableInPlace
                ? 'Save changes'
                : 'Save skill'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { SkillEditorDialog, type SkillEditorMode }
