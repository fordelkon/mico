import type { SkillDocument, SkillSource } from '@mico/coding-agent/contracts'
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
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect,
  Skeleton,
  Toggle,
  TooltipProvider
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type {
  SkillSettings,
  SkillSourceInfo,
  SkillTrustPolicy
} from '@shared/ipc/schemas/skill-settings'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode2,
  FolderGit2,
  FolderOpen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Star,
  Terminal,
  Trash2,
  Upload,
  User,
  X
} from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAlert,
  SettingsCardAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { SkillDetailDialog } from './skill-detail-dialog'
import { SkillEditorDialog, type SkillEditorMode } from './skill-editor-dialog'
import {
  EXCEPTION_TRUST_BADGE,
  isBlockedByTrustPolicy,
  isWritableSource,
  loadError,
  SKILL_SOURCES,
  type Skill,
  skillNeedsReview,
  sourceLabels,
  sourceShortLabels
} from './skill-presentation'
import { useSkillsCatalog } from './use-skills-catalog'

const SKILLS_PER_SOURCE_CAP = 10

type StatusFilter = 'all' | 'favorites' | 'needs-review' | 'manual-only'

type InlineContentEntry = {
  readonly status: 'loading' | 'loaded' | 'error'
  readonly document?: SkillDocument
  readonly error?: string
}

const TRUST_POLICY_OPTIONS: readonly SegmentedOption<SkillTrustPolicy>[] = [
  { value: 'reject-only', label: 'Reject only' },
  { value: 'block-unsafe', label: 'Block unsafe' },
  { value: 'safe-only', label: 'Safe only' }
]

function changeMembership<T extends string>(values: T[], item: T, included: boolean): T[] {
  return included ? [...new Set([...values, item])] : values.filter((value) => value !== item)
}

function sourceIcon(source: SkillSource): React.JSX.Element {
  if (source.startsWith('project-')) {
    return <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
  }
  if (source === 'user-claude' || source === 'user-codex') {
    return <Terminal aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
  }
  if (source === 'user-agents' || source === 'user-config-agents') {
    return <User aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
  }
  return <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

interface SourceFolderGroupProps {
  title: string
  items: readonly SkillSourceInfo[]
  disabledSources: readonly SkillSource[]
  projectId: string | undefined
  saving: boolean
  onToggle: (source: SkillSource, enabled: boolean) => void
  onOpenFolder: (item: SkillSourceInfo) => void
}

function SourceFolderGroup({
  title,
  items,
  disabledSources,
  projectId,
  saving,
  onToggle,
  onOpenFolder
}: SourceFolderGroupProps): React.JSX.Element {
  return (
    <div className="space-y-2">
      <div className="px-0.5 text-xs font-medium text-text-secondary">{title}</div>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {items.map((item) => {
          const enabled = !disabledSources.includes(item.source)
          const toggleId = `skill-source-${item.source}`
          const canOpen = Boolean(projectId) && (item.exists || item.writable)
          const countLabel =
            item.skillCount > 0
              ? `${item.skillCount} ${item.skillCount === 1 ? 'skill' : 'skills'}`
              : item.exists
                ? 'Empty'
                : 'Not created'

          return (
            <div
              className={
                enabled
                  ? 'flex items-center justify-between gap-2.5 rounded-lg border border-border-hairline bg-surface-well/55 px-3 py-2 transition-[background-color,opacity] duration-150 ease-ll-out hover:bg-surface-hover motion-reduce:transition-none'
                  : 'flex items-center justify-between gap-2.5 rounded-lg border border-border-hairline/70 bg-surface-well/30 px-3 py-2 opacity-75 transition-[background-color,opacity] duration-150 ease-ll-out hover:bg-surface-hover hover:opacity-100 motion-reduce:transition-none'
              }
              key={item.source}
            >
              <label className="min-w-0 flex-1 cursor-pointer space-y-1" htmlFor={toggleId}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={
                      enabled
                        ? 'text-xs font-medium text-text-primary'
                        : 'text-xs font-medium text-text-tertiary'
                    }
                  >
                    {sourceShortLabels[item.source]}
                  </span>
                  {item.skillCount > 0 ? (
                    <Badge ink={false} size="sm" variant="secondary">
                      {countLabel}
                    </Badge>
                  ) : (
                    <span className="text-[11px] text-text-tertiary">{countLabel}</span>
                  )}
                </div>
                <div className="truncate font-mono text-[11px] text-text-tertiary">
                  {item.displayPath}
                </div>
              </label>
              <div className="flex shrink-0 items-center gap-1">
                <IconTooltipButton
                  className="text-text-tertiary hover:text-text-primary"
                  disabled={!canOpen}
                  icon={<FolderOpen aria-hidden="true" className="size-3.5" />}
                  ink={false}
                  label={`Open ${sourceLabels[item.source]} folder`}
                  onClick={() => onOpenFolder(item)}
                  size="icon-xs"
                  tooltip={
                    item.exists
                      ? `Open ${item.displayPath}`
                      : item.writable
                        ? `Create and open ${item.displayPath}`
                        : 'Folder has not been created yet'
                  }
                  type="button"
                  variant="ghost"
                />
                <Toggle
                  aria-label={`Enable ${sourceLabels[item.source]}`}
                  checked={enabled}
                  disabled={saving}
                  id={toggleId}
                  ink={false}
                  onCheckedChange={(checked) => onToggle(item.source, checked)}
                />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

interface SkillsCardGroupProps {
  skills: Skill[]
  preferences?: SkillSettings
  saving: boolean
  expandedIds: ReadonlySet<string>
  inlineContent: Readonly<Record<string, InlineContentEntry>>
  editingSkillId: string | null
  onToggleInlineContent: (skill: Skill) => void
  onRetryInlineContent: (skill: Skill) => void
  onInspect: (skill: Skill, button: HTMLButtonElement) => void
  onEdit: (skill: Skill) => void
  onReveal: (skill: Skill) => void
  onRequestDelete: (skill: Skill) => void
  update: (next: SkillSettings) => Promise<boolean>
}

function SkillsCardGroup({
  skills,
  preferences,
  saving,
  expandedIds,
  inlineContent,
  editingSkillId,
  onToggleInlineContent,
  onRetryInlineContent,
  onInspect,
  onEdit,
  onReveal,
  onRequestDelete,
  update
}: SkillsCardGroupProps): React.JSX.Element {
  const [expandedList, setExpandedList] = React.useState(false)
  const visibleSkills = expandedList ? skills : skills.slice(0, SKILLS_PER_SOURCE_CAP)
  const hiddenCount = skills.length - visibleSkills.length

  return (
    <TooltipProvider delayDuration={350}>
      <div className="flex flex-col gap-2 px-3 pb-3">
        {visibleSkills.map((skill) => {
          const favorite = Boolean(preferences?.favorites.includes(skill.id))
          const disabledSource = Boolean(preferences?.disabledSources.includes(skill.source))
          const trustPolicy = preferences?.trustPolicy ?? 'reject-only'
          const trustBlocked = isBlockedByTrustPolicy(skill.trustGrade, trustPolicy)
          const isRejected = skill.trustGrade === 'REJECT'
          const isSkillOff =
            disabledSource || isRejected || Boolean(preferences?.disabledSkills.includes(skill.id))
          const trustMeta =
            skill.trustGrade && skill.trustGrade !== 'SAFE'
              ? EXCEPTION_TRUST_BADGE[skill.trustGrade]
              : undefined
          const hasReviewIssues =
            (skill.lintWarnings?.length ?? 0) > 0 || (skill.collisions?.length ?? 0) > 0
          const contentOpen = expandedIds.has(skill.id)
          const contentEntry = inlineContent[skill.id]
          const isLoadingEdit = editingSkillId === skill.id

          return (
            <div
              className="rounded-xl border border-border-hairline bg-surface-primary/80 p-3.5 transition-colors duration-150 ease-ll-out hover:border-border-subtle motion-reduce:transition-none"
              data-slot="skill-card"
              key={skill.id}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={
                        isSkillOff
                          ? 'text-sm font-medium text-text-secondary wrap-anywhere'
                          : 'text-sm font-medium text-text-primary wrap-anywhere'
                      }
                    >
                      {skill.name}
                    </span>
                    {skill.disableModelInvocation && skill.userInvocable ? (
                      <Badge ink={false} size="sm" variant="outline">
                        Manual only
                      </Badge>
                    ) : null}
                    {!skill.userInvocable ? (
                      <Badge ink={false} size="sm" variant="outline">
                        Model only
                      </Badge>
                    ) : null}
                    {trustMeta ? (
                      <Badge ink={false} size="sm" variant={trustMeta.variant}>
                        {trustMeta.label}
                      </Badge>
                    ) : null}
                    {hasReviewIssues ? (
                      <Badge ink={false} size="sm" variant="warning">
                        Needs review
                      </Badge>
                    ) : null}
                    {trustBlocked ? (
                      <Badge ink={false} size="sm" variant="secondary">
                        Model blocked
                      </Badge>
                    ) : null}
                  </div>
                  <p className="line-clamp-2 text-xs leading-relaxed text-text-secondary wrap-anywhere">
                    {skill.description}
                  </p>
                  {skill.domain || skill.tags?.length ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-tertiary">
                      {skill.domain ? <span>{skill.domain}</span> : null}
                      {skill.tags?.length ? (
                        <span className="truncate">{skill.tags.slice(0, 5).join(' · ')}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                {preferences ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <IconTooltipButton
                      aria-pressed={favorite}
                      className="rounded-lg text-text-tertiary transition-[background-color,color] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-brand-surface aria-pressed:text-brand aria-pressed:hover:bg-brand-surface motion-reduce:transition-none"
                      disabled={saving}
                      icon={
                        <Star
                          aria-hidden="true"
                          className={favorite ? 'size-3.5 fill-current' : 'size-3.5'}
                        />
                      }
                      ink={false}
                      label={`Favorite ${skill.name}`}
                      onClick={() =>
                        void update({
                          ...preferences,
                          favorites: changeMembership(preferences.favorites, skill.id, !favorite)
                        })
                      }
                      size="icon-sm"
                      tooltip={
                        favorite ? 'Unpin from $ skill picker' : 'Pin to top of $ skill picker'
                      }
                      type="button"
                      variant="ghost"
                    />
                    <Toggle
                      aria-label={`Enable ${skill.name}`}
                      checked={
                        !disabledSource &&
                        !isRejected &&
                        !preferences.disabledSkills.includes(skill.id)
                      }
                      disabled={saving || disabledSource || isRejected}
                      ink={false}
                      onCheckedChange={(enabled) =>
                        void update({
                          ...preferences,
                          disabledSkills: changeMembership(
                            preferences.disabledSkills,
                            skill.id,
                            !enabled
                          )
                        })
                      }
                    />
                  </div>
                ) : null}
              </div>

              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border-hairline/70 pt-2">
                <button
                  aria-expanded={contentOpen}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
                  onClick={() => onToggleInlineContent(skill)}
                  type="button"
                >
                  <ChevronDown
                    aria-hidden="true"
                    className={
                      contentOpen
                        ? 'size-3.5 rotate-180 text-text-tertiary transition-transform duration-150 ease-ll-out motion-reduce:transition-none'
                        : 'size-3.5 text-text-tertiary transition-transform duration-150 ease-ll-out motion-reduce:transition-none'
                    }
                  />
                  <span>View content</span>
                </button>
                <div className="flex items-center gap-1">
                  <Button
                    aria-label={`View ${skill.name}`}
                    className="h-6 gap-1 px-2 text-xs text-text-secondary hover:text-text-primary"
                    ink={false}
                    onClick={(event) => onInspect(skill, event.currentTarget)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    <Eye aria-hidden="true" className="size-3.5" />
                    Inspect
                  </Button>
                  <Button
                    aria-label={`${isWritableSource(skill.source) ? 'Edit' : 'Edit copy of'} ${skill.name}`}
                    className="h-6 gap-1 px-2 text-xs text-text-secondary hover:text-text-primary"
                    disabled={isLoadingEdit}
                    ink={false}
                    onClick={() => onEdit(skill)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    <Pencil aria-hidden="true" className="size-3.5" />
                    {isLoadingEdit
                      ? 'Opening…'
                      : isWritableSource(skill.source)
                        ? 'Edit'
                        : 'Edit copy'}
                  </Button>
                  <IconTooltipButton
                    className="text-text-tertiary hover:text-text-primary"
                    icon={<FolderOpen aria-hidden="true" className="size-3.5" />}
                    ink={false}
                    label={`Reveal ${skill.name}`}
                    onClick={() => onReveal(skill)}
                    size="icon-xs"
                    tooltip="Reveal SKILL.md in file manager"
                    type="button"
                    variant="ghost"
                  />
                  {isWritableSource(skill.source) && (
                    <IconTooltipButton
                      className="text-text-tertiary hover:bg-danger-surface/65 hover:text-destructive"
                      icon={<Trash2 aria-hidden="true" className="size-3.5" />}
                      ink={false}
                      label={`Delete ${skill.name}`}
                      onClick={() => onRequestDelete(skill)}
                      size="icon-xs"
                      tooltip="Delete skill"
                      type="button"
                      variant="ghost"
                    />
                  )}
                </div>
              </div>

              {contentOpen ? (
                <div className="mt-2.5 overflow-hidden rounded-lg border border-border-hairline bg-code-body">
                  {!contentEntry || contentEntry.status === 'loading' ? (
                    <div className="space-y-2 p-3" role="status">
                      <span className="sr-only">Loading {skill.name} content</span>
                      <Skeleton className="h-3 w-3/4 rounded-sm" />
                      <Skeleton className="h-3 w-full rounded-sm" />
                      <Skeleton className="h-3 w-2/3 rounded-sm" />
                    </div>
                  ) : contentEntry.status === 'error' ? (
                    <div className="p-3">
                      <SettingsAlert
                        action={
                          <Button
                            ink={false}
                            onClick={() => onRetryInlineContent(skill)}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            Retry
                          </Button>
                        }
                        variant="destructive"
                      >
                        {contentEntry.error}
                      </SettingsAlert>
                    </div>
                  ) : (
                    <pre className="max-h-56 overflow-auto p-3 font-mono text-xs leading-relaxed text-text-primary">
                      <code>{contentEntry.document?.content ?? ''}</code>
                    </pre>
                  )}
                </div>
              ) : null}
            </div>
          )
        })}
        {skills.length > SKILLS_PER_SOURCE_CAP ? (
          <div className="flex justify-center pt-1">
            <Button
              ink={false}
              onClick={() => setExpandedList((prev) => !prev)}
              size="xs"
              type="button"
              variant="ghost"
            >
              {expandedList ? 'Show less' : `Show more (${hiddenCount})`}
            </Button>
          </div>
        ) : null}
      </div>
    </TooltipProvider>
  )
}

function SkillsSettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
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
  const [inlineState, setInlineState] = React.useState<{
    scopeKey: string
    expandedIds: string[]
    content: Record<string, InlineContentEntry>
  }>({ scopeKey: '', expandedIds: [], content: {} })

  const selectedSkill = selection && selection.projectId === projectId ? selection.skill : null
  const selectedButton = React.useRef<HTMLButtonElement | null>(null)
  const searchInputRef = React.useRef<HTMLInputElement | null>(null)
  const catalogRevision = current?.revision ?? 0
  const scopeKey = `${projectId ?? ''}:${catalogRevision}`
  const expandedInline = inlineState.scopeKey === scopeKey ? inlineState.expandedIds : []
  const inlineContent = inlineState.scopeKey === scopeKey ? inlineState.content : {}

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

  const workspaceSelectOptions = React.useMemo(
    () =>
      projectOptions(projects)
        .slice(1)
        .map((option) => ({
          value: option.value,
          label: <span className="block max-w-40 truncate">{option.label}</span>
        })),
    [projects]
  )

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

  const policyCustomized = Boolean(
    value &&
      (Boolean(value.manualOnly) ||
        Boolean(value.suggestExtraction) ||
        value.trustPolicy !== 'reject-only')
  )

  const workspaceSourceInfos = sourceInfos.filter((item) => item.scope === 'project')
  const userSourceInfos = sourceInfos.filter((item) => item.scope === 'user')
  const activeFolderCount = sourceInfos.filter((item) => item.skillCount > 0).length
  const expandedInlineSet = new Set(expandedInline)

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

  const loadInlineDocument = (skill: Skill): void => {
    if (!projectId) return
    const targetScopeKey = scopeKey
    setInlineState((prev) => {
      const base =
        prev.scopeKey === targetScopeKey
          ? prev
          : { scopeKey: targetScopeKey, expandedIds: [], content: {} }
      return {
        ...base,
        content: { ...base.content, [skill.id]: { status: 'loading' } }
      }
    })
    void window.api.skills.readDocument({ projectId, skillId: skill.id }).then(
      (document) => {
        setInlineState((prev) => {
          if (prev.scopeKey !== targetScopeKey) return prev
          return {
            ...prev,
            content: { ...prev.content, [skill.id]: { status: 'loaded', document } }
          }
        })
      },
      (err) => {
        setInlineState((prev) => {
          if (prev.scopeKey !== targetScopeKey) return prev
          return {
            ...prev,
            content: {
              ...prev.content,
              [skill.id]: {
                status: 'error',
                error: loadError(cleanIpcMessage(err, ''), 'SKILL.md')
              }
            }
          }
        })
      }
    )
  }

  const handleToggleInlineContent = (skill: Skill): void => {
    const isOpen = expandedInlineSet.has(skill.id)
    if (isOpen) {
      setInlineState((prev) =>
        prev.scopeKey === scopeKey
          ? { ...prev, expandedIds: prev.expandedIds.filter((id) => id !== skill.id) }
          : prev
      )
      return
    }
    setInlineState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev : { scopeKey, expandedIds: [], content: {} }
      return {
        ...base,
        expandedIds: base.expandedIds.includes(skill.id)
          ? base.expandedIds
          : [...base.expandedIds, skill.id]
      }
    })
    const existing = inlineContent[skill.id]
    if (!existing || existing.status === 'error') {
      loadInlineDocument(skill)
    }
  }

  const handleOpenSourceFolder = (item: SkillSourceInfo): void => {
    if (!projectId) return
    setActionError(null)
    void window.api.skills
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
    void window.api.skills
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
    void window.api.skills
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
      const document = await window.api.skills.readDocument({ projectId, skillId: skill.id })
      if (revision !== editorRevision.current) return
      setSelection(null)
      setEditorMode({ kind: 'edit', skill, initialContent: document.content })
    } catch (err) {
      if (revision === editorRevision.current)
        setActionError(cleanIpcMessage(err, `Could not open ${skill.name} for editing.`))
    } finally {
      setEditingSkillId((current) => (current === skill.id ? null : current))
    }
  }

  const handleImportFromDialog = async (kind: 'file' | 'folder'): Promise<void> => {
    if (!projectId) return
    const revision = ++editorRevision.current
    setActionError(null)
    try {
      const preview = await window.api.skills.importFromDialog({ projectId, kind })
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
      if (revision === editorRevision.current)
        setActionError(cleanIpcMessage(err, 'Could not import the selected skill.'))
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!projectId || !deleteTarget) return
    setDeleting(true)
    setActionError(null)
    try {
      await window.api.skills.delete({ projectId, skillId: deleteTarget.id })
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

  return (
    <>
      <SettingsPageShell
        actions={
          <TooltipProvider delayDuration={350}>
            <div className="flex flex-wrap items-center gap-2">
              {activeProject && workspaceSelectOptions.length > 1 ? (
                <RadioSelect
                  align="end"
                  aria-label="Skills workspace"
                  ink={false}
                  onValueChange={(nextId) => {
                    setSelection(null)
                    setActionError(null)
                    selectProject(nextId)
                  }}
                  options={workspaceSelectOptions}
                  value={activeProject.id}
                />
              ) : activeProject ? (
                <Badge className="max-w-36 truncate" ink={false} variant="outline">
                  {activeProject.name}
                </Badge>
              ) : null}
              <Button
                disabled={!projectId}
                ink={false}
                onClick={() => {
                  editorRevision.current += 1
                  setActionError(null)
                  setEditorMode({ kind: 'create' })
                }}
                size="sm"
                type="button"
              >
                <Plus aria-hidden="true" className="size-3.5" />
                Create skill
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    disabled={!projectId}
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
                  <DropdownMenuItem onSelect={() => void handleImportFromDialog('file')}>
                    <FolderOpen aria-hidden="true" />
                    Import Markdown file…
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void handleImportFromDialog('folder')}>
                    <FolderOpen aria-hidden="true" className="size-3.5" />
                    Import skill folder…
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      editorRevision.current += 1
                      setActionError(null)
                      setEditorMode({ kind: 'import', initialTab: 'raw' })
                    }}
                  >
                    <FileCode2 aria-hidden="true" />
                    Paste Markdown…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                disabled={!projectId}
                ink={false}
                onClick={handleOpenDefaultFolder}
                size="sm"
                type="button"
                variant="outline"
              >
                <FolderOpen aria-hidden="true" className="size-3.5" />
                Open folder
              </Button>
              <IconTooltipButton
                disabled={!currentWorkspaces}
                icon={
                  <RefreshCw
                    aria-hidden="true"
                    className={isRefreshing ? 'size-4 animate-spin' : 'size-4'}
                  />
                }
                ink={false}
                label="Refresh"
                onClick={refresh}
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
        {error ? (
          <SettingsAlert
            action={
              <Button ink={false} onClick={reload} size="sm" type="button" variant="outline">
                Reload preferences
              </Button>
            }
          >
            {error}
          </SettingsAlert>
        ) : null}

        {actionError ? (
          <SettingsAlert
            action={
              <Button
                ink={false}
                onClick={() => setActionError(null)}
                size="xs"
                type="button"
                variant="outline"
              >
                Dismiss
              </Button>
            }
            variant="destructive"
          >
            {actionError}
          </SettingsAlert>
        ) : null}

        {value ? (
          <SettingsSectionCard
            action={
              policyCustomized ? (
                <Button
                  disabled={saving}
                  ink={false}
                  onClick={() =>
                    void update({
                      ...value,
                      manualOnly: false,
                      suggestExtraction: false,
                      trustPolicy: 'reject-only'
                    })
                  }
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <RotateCcw aria-hidden="true" className="size-3" />
                  Restore defaults
                </Button>
              ) : undefined
            }
            anchorId="settings-skills-policy"
            contentClassName={settingsRowListClass}
            padded={false}
            title="Invocation & trust policy"
          >
            <SettingsRow
              description="Let the model discover and load eligible skills automatically. Turn off to run skills only when invoked manually with $skill (synced with Chat → Tools)."
              htmlFor="skills-auto-discovery"
              title="Automatic skill discovery"
            >
              <Toggle
                aria-label="Automatic skill discovery"
                checked={!(value.manualOnly ?? false)}
                disabled={saving}
                id="skills-auto-discovery"
                ink={false}
                onCheckedChange={(auto) => void update({ ...value, manualOnly: !auto })}
              />
            </SettingsRow>
            <SettingsRow
              description="Propose a reusable workflow after checks pass. Approved skills run only when selected."
              help={
                value.disabledSources.includes('project-agents') ? (
                  <span id="extraction-help">
                    Enable Workspace (.agents) in Skill sources to use this feature.
                  </span>
                ) : undefined
              }
              htmlFor="skills-suggest-extraction"
              title="Suggest reusable skills"
            >
              <Toggle
                aria-describedby={
                  value.disabledSources.includes('project-agents') ? 'extraction-help' : undefined
                }
                aria-label="Suggest reusable skills"
                checked={value.suggestExtraction ?? false}
                disabled={saving || value.disabledSources.includes('project-agents')}
                id="skills-suggest-extraction"
                ink={false}
                onCheckedChange={(checked) => void update({ ...value, suggestExtraction: checked })}
              />
            </SettingsRow>
            <SettingsRow
              help="Blocked skills cannot be loaded automatically by the model. REJECT skills are always blocked; explicit $skill invocation remains available for non-rejected skills."
              title="Skill trust policy"
            >
              <SettingsSegmentedControl
                aria-label="Skill trust policy"
                disabled={saving}
                onValueChange={(nextPolicy) => void update({ ...value, trustPolicy: nextPolicy })}
                options={TRUST_POLICY_OPTIONS}
                value={value.trustPolicy}
              />
            </SettingsRow>
          </SettingsSectionCard>
        ) : null}

        {value ? (
          <SettingsSectionCard
            anchorId="settings-skills-sources"
            contentClassName="overflow-hidden"
            padded={false}
          >
            <Collapsible className="px-4 py-3">
              <CollapsibleTrigger asChild>
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md text-left text-[13px] font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
                  type="button"
                >
                  <ChevronRight
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 ease-ll-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                  />
                  <span>Skill sources</span>
                  <span className="ml-auto flex items-center gap-2 text-xs font-normal text-text-tertiary tabular-nums">
                    {activeFolderCount > 0 ? <span>{activeFolderCount} active</span> : null}
                    {value.disabledSources.length > 0 ? (
                      <span>{value.disabledSources.length} off</span>
                    ) : null}
                  </span>
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-3.5" ink={false}>
                <TooltipProvider delayDuration={350}>
                  <div className="space-y-4 border-t border-border-hairline pt-3.5">
                    <SourceFolderGroup
                      disabledSources={value.disabledSources}
                      items={workspaceSourceInfos}
                      onOpenFolder={handleOpenSourceFolder}
                      onToggle={toggleSource}
                      projectId={projectId}
                      saving={saving}
                      title="Workspace folders"
                    />
                    <div className="border-t border-border-hairline pt-3.5">
                      <SourceFolderGroup
                        disabledSources={value.disabledSources}
                        items={userSourceInfos}
                        onOpenFolder={handleOpenSourceFolder}
                        onToggle={toggleSource}
                        projectId={projectId}
                        saving={saving}
                        title="User folders"
                      />
                    </div>
                  </div>
                </TooltipProvider>
              </CollapsibleContent>
            </Collapsible>
          </SettingsSectionCard>
        ) : null}

        <SettingsSectionCard
          aria-label="Skill catalog"
          contentClassName="overflow-hidden"
          padded={false}
        >
          <section
            aria-label="Skill catalog controls"
            className="space-y-2.5 border-b border-border-hairline bg-surface-well px-4 py-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <InputGroup
                className="h-8 min-w-0 flex-1 basis-56 border-border-subtle bg-surface-primary shadow-none dark:bg-surface-primary"
                ink={false}
              >
                <InputGroupAddon align="inline-start">
                  <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label="Search skills"
                  onChange={(event) => {
                    setQuery(event.target.value)
                    setCollapsedSources([])
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && query) {
                      event.preventDefault()
                      setQuery('')
                      setCollapsedSources([])
                    }
                  }}
                  placeholder="Search skills by name, tag, domain, or source… (/ or ⌘F)"
                  ref={searchInputRef}
                  value={query}
                />
                {allSkills.length > 0 ? (
                  <InputGroupAddon align="inline-end">
                    <span className="text-[11px] text-text-tertiary tabular-nums">
                      {skills.length}/{allSkills.length}
                    </span>
                  </InputGroupAddon>
                ) : null}
                {query ? (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      aria-label="Clear search"
                      onClick={() => {
                        setQuery('')
                        setCollapsedSources([])
                      }}
                      size="icon-xs"
                    >
                      <X aria-hidden="true" />
                    </InputGroupButton>
                  </InputGroupAddon>
                ) : null}
              </InputGroup>
            </div>

            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Filter by status"
            >
              {statusPills.map((pill) => {
                const active = statusFilter === pill.id
                return (
                  <button
                    aria-pressed={active}
                    className={
                      active
                        ? 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border border-brand-border bg-brand-surface px-2.5 text-xs font-medium text-brand transition-colors duration-150 ease-ll-out focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                        : 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border border-border-subtle bg-surface-primary px-2.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                    }
                    key={pill.id}
                    onClick={() => {
                      setStatusFilter(pill.id)
                      setCollapsedSources([])
                    }}
                    type="button"
                  >
                    {pill.id === 'favorites' ? (
                      <Star
                        aria-hidden="true"
                        className={active ? 'size-3 fill-current' : 'size-3'}
                      />
                    ) : null}
                    <span>{pill.label}</span>
                    {pill.count > 0 && pill.id !== 'all' ? (
                      <span className="text-[11px] opacity-80 tabular-nums">{pill.count}</span>
                    ) : null}
                  </button>
                )
              })}
            </div>

            {sourcesWithSkills.length > 1 ? (
              <div
                aria-label="Filter by source"
                className="flex flex-wrap items-center gap-1.5 border-t border-border-hairline/70 pt-2"
                role="group"
              >
                <button
                  aria-pressed={effectiveSourceFilter === 'all'}
                  className={
                    effectiveSourceFilter === 'all'
                      ? 'inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-surface-active px-2.5 text-xs font-medium text-text-primary transition-colors duration-150 ease-ll-out focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                      : 'inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-transparent px-2.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                  }
                  onClick={() => {
                    setSourceFilter('all')
                    setCollapsedSources([])
                  }}
                  type="button"
                >
                  All sources
                </button>
                {sourcesWithSkills.map((item) => {
                  const active = effectiveSourceFilter === item
                  const count = sourceCounts.get(item) ?? 0
                  return (
                    <button
                      aria-pressed={active}
                      className={
                        active
                          ? 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full bg-surface-active px-2.5 text-xs font-medium text-text-primary transition-colors duration-150 ease-ll-out focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                          : 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full bg-transparent px-2.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                      }
                      key={item}
                      onClick={() => {
                        setSourceFilter(item)
                        setCollapsedSources([])
                      }}
                      type="button"
                    >
                      <span>{sourceShortLabels[item]}</span>
                      <span className="text-[11px] text-text-tertiary tabular-nums">{count}</span>
                    </button>
                  )
                })}
              </div>
            ) : null}
          </section>

          {value && visible.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-hairline px-4 py-2">
              <span className="text-xs text-text-tertiary tabular-nums">
                {enabledVisibleCount} of {visible.length} visible{' '}
                {visible.length === 1 ? 'skill' : 'skills'} enabled
              </span>
              {editable.length > 1 ? (
                <div className="flex items-center gap-1">
                  <Button
                    disabled={
                      saving || !editable.some((skill) => value.disabledSkills.includes(skill.id))
                    }
                    ink={false}
                    onClick={() => changeAll(true)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    Enable visible
                  </Button>
                  <Button
                    disabled={
                      saving || editable.every((skill) => value.disabledSkills.includes(skill.id))
                    }
                    ink={false}
                    onClick={() => changeAll(false)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    Disable visible
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {!currentWorkspaces ? (
            <SettingsRowsSkeleton label="Loading workspaces" />
          ) : currentWorkspaces.error ? (
            <SettingsCardAlert
              action={
                <Button ink={false} onClick={refresh} size="sm" type="button" variant="outline">
                  Retry
                </Button>
              }
              variant="destructive"
            >
              {currentWorkspaces.error}
            </SettingsCardAlert>
          ) : !projectId ? (
            <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
              <EmptyHeader>
                <EmptyTitle>No workspace selected</EmptyTitle>
                <EmptyDescription>Add a workspace in Workspaces to browse skills.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : !current ? (
            <SettingsRowsSkeleton label="Loading skills" />
          ) : current.error ? (
            <SettingsCardAlert
              action={
                <Button ink={false} onClick={refresh} size="sm" type="button" variant="outline">
                  Retry
                </Button>
              }
              variant="destructive"
            >
              {current.error}
            </SettingsCardAlert>
          ) : skills.length ? (
            <div className="divide-y divide-border-hairline">
              {groups.map(({ source: item, skills: groupSkills }) => {
                const sourceOff = value?.disabledSources.includes(item)
                return (
                  <Collapsible
                    key={item}
                    onOpenChange={(open) =>
                      setCollapsedSources(changeMembership(collapsedSources, item, !open))
                    }
                    open={!collapsedSources.includes(item)}
                  >
                    <CollapsibleTrigger
                      className="flex w-full cursor-pointer items-center gap-2 px-4 py-2.5 text-left text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
                      type="button"
                    >
                      <ChevronRight
                        aria-hidden="true"
                        className="size-3.5 shrink-0 transition-transform duration-150 ease-ll-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                      />
                      {sourceIcon(item)}
                      <span>{sourceLabels[item]}</span>
                      {sourceOff ? (
                        <span className="text-xs font-normal text-text-tertiary">Source off</span>
                      ) : null}
                      <Badge className="ml-auto" ink={false} size="sm" variant="secondary">
                        {groupSkills.length}
                      </Badge>
                    </CollapsibleTrigger>
                    <CollapsibleContent ink={false}>
                      <SkillsCardGroup
                        editingSkillId={editingSkillId}
                        expandedIds={expandedInlineSet}
                        inlineContent={inlineContent}
                        onEdit={(skill) => void handleEditSkill(skill)}
                        onInspect={(skill, button) => {
                          selectedButton.current = button
                          setSelection({ projectId, skill })
                        }}
                        onRequestDelete={(skill) => setDeleteTarget(skill)}
                        onRetryInlineContent={loadInlineDocument}
                        onReveal={handleRevealSkill}
                        onToggleInlineContent={handleToggleInlineContent}
                        preferences={value}
                        saving={saving}
                        skills={groupSkills}
                        update={update}
                      />
                    </CollapsibleContent>
                  </Collapsible>
                )
              })}
            </div>
          ) : (
            <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
              <EmptyHeader>
                <EmptyTitle>
                  {allSkills.length ? 'No matching skills' : 'No skills found'}
                </EmptyTitle>
                <EmptyDescription>
                  {allSkills.length
                    ? 'No skills match the current filters.'
                    : 'Create a new skill, import one from disk, or add a SKILL.md folder and refresh.'}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                {hasActiveFilters ? (
                  <Button
                    ink={false}
                    onClick={resetFilters}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    Reset filters
                  </Button>
                ) : (
                  <Button
                    ink={false}
                    onClick={() => setEditorMode({ kind: 'create' })}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <Plus aria-hidden="true" className="size-3.5" />
                    Create skill
                  </Button>
                )}
              </EmptyContent>
            </Empty>
          )}
        </SettingsSectionCard>

        {current?.catalog?.diagnostics.length ? (
          <SettingsSectionCard contentClassName="overflow-hidden" padded={false}>
            <Collapsible className="px-4 py-3">
              <CollapsibleTrigger asChild>
                <button
                  className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md text-left text-sm font-medium text-text-primary transition-colors duration-150 ease-ll-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
                  type="button"
                >
                  <span className="flex items-center gap-2">
                    <ChevronRight
                      aria-hidden="true"
                      className="size-4 shrink-0 text-text-tertiary transition-transform duration-150 ease-ll-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                    />
                    <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-warning" />
                    <span>Discovery notices</span>
                  </span>
                  <span className="text-xs font-medium text-warning tabular-nums">
                    {current.catalog.diagnostics.length}
                  </span>
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-3.5" ink={false}>
                <ul className="divide-y divide-border-hairline border-t border-border-hairline">
                  {current.catalog.diagnostics.map(
                    ({ path, source: diagnosticSource, message }, index) => (
                      <li
                        className="py-2.5 text-xs text-text-secondary wrap-anywhere first:pt-3 last:pb-0"
                        key={`${path}:${index}`}
                      >
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="font-medium text-text-primary">
                            {sourceLabels[diagnosticSource]}
                          </span>
                          <span className="font-mono text-[11px] text-text-tertiary">{path}</span>
                        </div>
                        <p className="mt-1 leading-relaxed">{message}</p>
                      </li>
                    )
                  )}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          </SettingsSectionCard>
        ) : null}
      </SettingsPageShell>

      {selectedSkill && projectId ? (
        <SkillDetailDialog
          disabled={Boolean(
            value?.disabledSources.includes(selectedSkill.source) ||
              value?.disabledSkills.includes(selectedSkill.id)
          )}
          key={`${projectId}:${selectedSkill.id}`}
          modelBlocked={isBlockedByTrustPolicy(
            selectedSkill.trustGrade,
            value?.trustPolicy ?? 'reject-only'
          )}
          onClose={() => setSelection(null)}
          onCloseAutoFocus={restoreFocus}
          onEdit={(skill, document) => void handleEditSkill(skill, document)}
          onReveal={handleRevealSkill}
          projectId={projectId}
          skill={selectedSkill}
        />
      ) : null}

      {editorMode && projectId ? (
        <SkillEditorDialog
          key={`${projectId}:${editorMode.kind}:${editorMode.kind === 'edit' ? editorMode.skill.id : editorMode.kind === 'import' ? (editorMode.initialName ?? 'paste') : 'new'}`}
          mode={editorMode}
          onClose={() => setEditorMode(null)}
          onSaved={({ skillId }) => {
            if (
              value &&
              editorMode.kind === 'edit' &&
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
          }}
          projectId={projectId}
        />
      ) : null}

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete skill</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? `Remove "${deleteTarget.name}" from ${sourceLabels[deleteTarget.source]}? This deletes SKILL.md and keeps supporting files on disk.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting} ink={false}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              ink={false}
              onClick={(event) => {
                event.preventDefault()
                void handleConfirmDelete()
              }}
              variant="destructive"
            >
              {deleting ? 'Deleting…' : 'Delete skill'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export { SkillsSettings }
