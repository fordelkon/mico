import type { SkillCatalog } from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import type {
  SkillSaveResult,
  SkillValidationResult,
  SkillWritableSource
} from '@shared/ipc/schemas/skill-settings'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import type { SegmentedOption } from '../settings-controls'
import {
  createEmptySkillFormDraft,
  isWritableSource,
  parseMarkdownToSkillForm,
  serializeSkillFormToMarkdown,
  type SkillFormDraft,
  updateSkillMarkdownField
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

const TARGET_SOURCE_OPTIONS: readonly SegmentedOption<SkillWritableSource>[] = [
  { value: 'project-agents', label: 'Workspace (.agents/skills)' },
  { value: 'user-agents', label: 'User (~/.agents/skills)' }
]

const VALIDATION_DEBOUNCE_MS = 250
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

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

function useSkillEditor({
  projectId,
  mode,
  onSaved
}: {
  projectId: string
  mode: SkillEditorMode
  onSaved: (result: SkillSaveResult) => void
}) {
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
  const nameValid = SKILL_NAME_PATTERN.test(effectiveName)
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
      void desktopApi.skills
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
            if (active) {
              setValidationSnapshot({
                key: validationKey,
                error: cleanIpcMessage(error, 'Could not validate SKILL.md.')
              })
            }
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

  const updateRawName = (nextName: string): void => {
    setSaveError(null)
    setConflictOverwriteReady(false)
    setDraft((prev) => ({ ...prev, name: nextName }))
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
      const preview = await desktopApi.skills.importFromDialog({ projectId, kind })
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
      const result = await desktopApi.skills.save({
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

  return {
    tab,
    draft,
    rawContent,
    tabSyncError,
    validation,
    validationError,
    validating,
    saving,
    importing,
    resources,
    saveError,
    conflictOverwriteReady,
    editingWritableInPlace,
    editingCopyFromReadOnly,
    effectiveName,
    nameValid,
    canSave,
    updateFormField,
    updateRawName,
    handleRawChange,
    handleTabChange,
    handleImportFromDialog,
    submitSave
  }
}

export { TARGET_SOURCE_OPTIONS, type SkillEditorMode, useSkillEditor }
