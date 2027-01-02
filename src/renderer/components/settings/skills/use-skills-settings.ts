import { SKILL_SOURCES, type SkillDocument, type SkillSource } from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { SkillSourceInfo } from '@shared/ipc/schemas/skill-settings'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import type { SkillEditorMode } from './skill-editor-dialog'
import {
  isWritableSource,
  type Skill,
  skillNeedsReview,
  sourceLabels,
  sourceShortLabels
} from './skill-presentation'
import { type InlineContentEntry, useSkillInlineContent } from './use-skill-inline-content'
import { useSkillsCatalog } from './use-skills-catalog'

type StatusFilter = 'all' | 'favorites' | 'needs-review' | 'manual-only'

function changeMembership<T extends string>(values: T[], item: T, included: boolean): T[] {
  return included ? [...new Set([...values, item])] : values.filter((value) => value !== item)
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function useSkillsSettings(initialProjectId?: string) {
  const { value, saving, update, error, reload } = usePreferences('skills')
  const {
    currentWorkspaces,
    projects,
    activeProject,
    projectId,
    selectProject,
    current,
    sources: sourceInfos,
    isRefreshing,
    refresh: refreshCatalog
  } = useSkillsCatalog(initialProjectId)

  const [query, setQuery] = React.useState('')
  const [sourceFilter, setSourceFilter] = React.useState<SkillSource | 'all'>('all')
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('all')
  const [collapsedSources, setCollapsedSources] = React.useState<SkillSource[]>([])
  const [selection, setSelection] = React.useState<{ projectId: string; skill: Skill } | null>(null)
  const [editorMode, setEditorMode] = React.useState<SkillEditorMode | null>(null)
  const editorRevision = React.useRef(0)
  const [editingSkillId, setEditingSkillId] = React.useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = React.useState<Skill | null>(null)
  const [deleting, setDeleting] = React.useState(false)
  const [actionError, setActionError] = React.useState<string | null>(null)

  const selectedSkill = selection && selection.projectId === projectId ? selection.skill : null
  const selectedButton = React.useRef<HTMLButtonElement | null>(null)
  const searchInputRef = React.useRef<HTMLInputElement | null>(null)
  const catalogRevision = current?.revision ?? 0
  const scopeKey = `${projectId ?? ''}:${catalogRevision}`
  const {
    expandedInlineSet,
    inlineContent,
    loadInlineDocument,
    toggleInlineContent: handleToggleInlineContent
  } = useSkillInlineContent(projectId, scopeKey)

  React.useLayoutEffect(
    () => () => {
      editorRevision.current += 1
    },
    [projectId]
  )

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (selectedSkill || editorMode || deleteTarget) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        if (!searchInputRef.current) return
        event.preventDefault()
        searchInputRef.current.focus()
        searchInputRef.current.select()
        return
      }
      if (
        event.key === '/' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableKeyboardTarget(event.target)
      ) {
        if (!searchInputRef.current) return
        event.preventDefault()
        searchInputRef.current.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [deleteTarget, editorMode, selectedSkill])

  const allSkills = current?.catalog?.skills ?? []
  const sourceCounts = new Map<SkillSource, number>()
  for (const skill of allSkills) {
    sourceCounts.set(skill.source, (sourceCounts.get(skill.source) ?? 0) + 1)
  }

  const sourcesWithSkills = SKILL_SOURCES.filter((item) => (sourceCounts.get(item) ?? 0) > 0)
  const effectiveSourceFilter =
    sourceFilter !== 'all' && (sourceCounts.get(sourceFilter) ?? 0) === 0 ? 'all' : sourceFilter

  const favorites = value?.favorites ?? []
  const disabledSources = value?.disabledSources ?? []
  const favoritesCount = allSkills.filter((skill) => favorites.includes(skill.id)).length
  const needsReviewCount = allSkills.filter(skillNeedsReview).length
  const manualOnlyCount = allSkills.filter((skill) => skill.disableModelInvocation).length

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const skills = allSkills.filter((skill) => {
    if (effectiveSourceFilter !== 'all' && skill.source !== effectiveSourceFilter) return false
    if (statusFilter === 'favorites' && !favorites.includes(skill.id)) return false
    if (statusFilter === 'needs-review' && !skillNeedsReview(skill)) return false
    if (statusFilter === 'manual-only' && !skill.disableModelInvocation) return false
    if (!normalizedQuery) return true
    const haystack = [
      skill.name,
      skill.description,
      skill.domain ?? '',
      skill.tags?.join(' ') ?? '',
      skill.whenToUse ?? '',
      sourceLabels[skill.source],
      sourceShortLabels[skill.source]
    ]
      .join(' ')
      .toLocaleLowerCase()
    return haystack.includes(normalizedQuery)
  })

  const groups = SKILL_SOURCES.map((item) => ({
    source: item,
    skills: skills.filter((skill) => skill.source === item)
  })).filter((group) => group.skills.length > 0)

  const visible = skills.filter((skill) => !collapsedSources.includes(skill.source))
  const editable = visible.filter(
    (skill) => !disabledSources.includes(skill.source) && skill.trustGrade !== 'REJECT'
  )
  const enabledVisibleCount = value
    ? editable.filter((skill) => !value.disabledSkills.includes(skill.id)).length
    : 0

  const statusPills: readonly { id: StatusFilter; label: string; count: number }[] = [
    { id: 'all', label: 'All', count: allSkills.length },
    { id: 'favorites', label: 'Favorites', count: favoritesCount },
    { id: 'needs-review', label: 'Needs review', count: needsReviewCount },
    { id: 'manual-only', label: 'Manual only', count: manualOnlyCount }
  ]

  const hasActiveFilters =
    Boolean(normalizedQuery) || effectiveSourceFilter !== 'all' || statusFilter !== 'all'

  const resetFilters = (): void => {
    setSourceFilter('all')
    setStatusFilter('all')
    setQuery('')
    setCollapsedSources([])
  }

  const changeAll = (enabled: boolean): void => {
    if (!value) return
    const disabledSkills = new Set(value.disabledSkills)
    for (const skill of editable) {
      if (enabled) disabledSkills.delete(skill.id)
      else disabledSkills.add(skill.id)
    }
    void update({ ...value, disabledSkills: [...disabledSkills] })
  }

  const toggleSource = (item: SkillSource, enabled: boolean): void => {
    if (!value) return
    void update({
      ...value,
      disabledSources: changeMembership(value.disabledSources, item, !enabled)
    })
  }

  const refresh = (): void => {
    setSelection(null)
    setActionError(null)
    refreshCatalog()
  }

  const restoreFocus = (event: Event): void => {
    event.preventDefault()
    selectedButton.current?.focus({ preventScroll: true })
  }

  const handleOpenSourceFolder = (item: SkillSourceInfo): void => {
    if (!projectId) return
    setActionError(null)
    void desktopApi.skills
      .openFolder({
        projectId,
        source: item.source,
        createIfMissing: item.writable
      })
      .catch((err) => {
        setActionError(cleanIpcMessage(err, 'Could not open skill folder.'))
      })
  }

  const handleOpenDefaultFolder = (): void => {
    if (!projectId) return
    setActionError(null)
    void desktopApi.skills
      .openFolder({
        projectId,
        source: 'project-agents',
        createIfMissing: true
      })
      .catch((err) => {
        setActionError(cleanIpcMessage(err, 'Could not open workspace skill folder.'))
      })
  }

  const handleRevealSkill = (skill: Skill): void => {
    if (!projectId) return
    setActionError(null)
    void desktopApi.skills
      .openFolder({
        projectId,
        skillId: skill.id
      })
      .catch((err) => {
        setActionError(
          cleanIpcMessage(err, 'Could not reveal SKILL.md. Check the folder and try again.')
        )
      })
  }

  const handleEditSkill = async (skill: Skill, preloaded?: SkillDocument): Promise<void> => {
    if (!projectId) return
    const revision = ++editorRevision.current
    setActionError(null)
    if (preloaded) {
      setSelection(null)
      setEditorMode({ kind: 'edit', skill, initialContent: preloaded.content })
      return
    }
    const cached = inlineContent[skill.id]
    if (cached?.status === 'loaded' && cached.document) {
      setSelection(null)
      setEditorMode({ kind: 'edit', skill, initialContent: cached.document.content })
      return
    }
    setEditingSkillId(skill.id)
    try {
      const document = await desktopApi.skills.readDocument({ projectId, skillId: skill.id })
      if (revision !== editorRevision.current) return
      setSelection(null)
      setEditorMode({ kind: 'edit', skill, initialContent: document.content })
    } catch (err) {
      if (revision === editorRevision.current) {
        setActionError(cleanIpcMessage(err, `Could not open ${skill.name} for editing.`))
      }
    } finally {
      setEditingSkillId((prev) => (prev === skill.id ? null : prev))
    }
  }

  const handleImportFromDialog = async (kind: 'file' | 'folder'): Promise<void> => {
    if (!projectId) return
    const revision = ++editorRevision.current
    setActionError(null)
    try {
      const preview = await desktopApi.skills.importFromDialog({ projectId, kind })
      if (!preview || revision !== editorRevision.current) return
      setEditorMode({
        kind: 'import',
        initialName: preview.name,
        importToken: preview.importToken,
        resourceCount: preview.resourceCount,
        initialContent: preview.content,
        initialValidation: preview.validation
      })
    } catch (err) {
      if (revision === editorRevision.current) {
        setActionError(cleanIpcMessage(err, 'Could not import the selected skill.'))
      }
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!projectId || !deleteTarget) return
    setDeleting(true)
    setActionError(null)
    try {
      await desktopApi.skills.delete({ projectId, skillId: deleteTarget.id })
      if (selection?.skill.id === deleteTarget.id) {
        setSelection(null)
      }
      setDeleteTarget(null)
      refreshCatalog()
    } catch (err) {
      setActionError(cleanIpcMessage(err, `Could not delete ${deleteTarget.name}.`))
      setDeleteTarget(null)
    } finally {
      setDeleting(false)
    }
  }

  const openCreateEditor = (): void => {
    editorRevision.current += 1
    setActionError(null)
    setEditorMode({ kind: 'create' })
  }

  const openPasteEditor = (): void => {
    editorRevision.current += 1
    setActionError(null)
    setEditorMode({ kind: 'import', initialTab: 'raw' })
  }

  const handleSkillSaved = (skillId: string): void => {
    if (
      value &&
      editorMode?.kind === 'edit' &&
      isWritableSource(editorMode.skill.source) &&
      editorMode.skill.id !== skillId
    ) {
      const replaceId = (ids: string[]): string[] => [
        ...new Set(ids.map((id) => (id === editorMode.skill.id ? skillId : id)))
      ]
      if (
        value.favorites.includes(editorMode.skill.id) ||
        value.disabledSkills.includes(editorMode.skill.id)
      ) {
        void update({
          ...value,
          favorites: replaceId(value.favorites),
          disabledSkills: replaceId(value.disabledSkills)
        })
      }
    }
    setEditorMode(null)
    refreshCatalog()
  }

  const selectWorkspace = (nextId: string): void => {
    setSelection(null)
    setActionError(null)
    selectProject(nextId)
  }

  const inspectSkill = (skill: Skill, button: HTMLButtonElement): void => {
    if (!projectId) return
    selectedButton.current = button
    setSelection({ projectId, skill })
  }

  const setSourceCollapsed = (source: SkillSource, collapsed: boolean): void => {
    setCollapsedSources((prev) => changeMembership(prev, source, collapsed))
  }

  return {
    value,
    saving,
    update,
    error,
    reload,
    currentWorkspaces,
    projects,
    activeProject,
    projectId,
    selectWorkspace,
    current,
    sourceInfos,
    isRefreshing,
    query,
    setQuery: (next: string) => {
      setQuery(next)
      setCollapsedSources([])
    },
    statusFilter,
    setStatusFilter: (next: StatusFilter) => {
      setStatusFilter(next)
      setCollapsedSources([])
    },
    effectiveSourceFilter,
    setSourceFilter: (next: SkillSource | 'all') => {
      setSourceFilter(next)
      setCollapsedSources([])
    },
    collapsedSources,
    setSourceCollapsed,
    selectedSkill,
    clearSelection: () => setSelection(null),
    inspectSkill,
    editorMode,
    closeEditor: () => setEditorMode(null),
    openCreateEditor,
    openPasteEditor,
    editingSkillId,
    deleteTarget,
    setDeleteTarget,
    deleting,
    actionError,
    setActionError,
    searchInputRef,
    allSkills,
    skills,
    groups,
    visible,
    editable,
    enabledVisibleCount,
    sourceCounts,
    sourcesWithSkills,
    statusPills,
    hasActiveFilters,
    expandedInlineSet,
    inlineContent,
    resetFilters,
    changeAll,
    toggleSource,
    refresh,
    restoreFocus,
    loadInlineDocument,
    handleToggleInlineContent,
    handleOpenSourceFolder,
    handleOpenDefaultFolder,
    handleRevealSkill,
    handleEditSkill,
    handleImportFromDialog,
    handleConfirmDelete,
    handleSkillSaved
  }
}

export { changeMembership, type InlineContentEntry, type StatusFilter, useSkillsSettings }
