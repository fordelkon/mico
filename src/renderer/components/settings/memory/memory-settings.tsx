import type { MemoryDriftState, MemoryTaskPhase } from '@mico/coding-agent/contracts'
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
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Toggle,
  TooltipProvider
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  MAX_RECALLED_TOPICS,
  type MemoryDriftResult,
  type MemoryItem,
  type MemorySettings as MemoryPreferences,
  type MemoryPreviewItem,
  type MemoryVersionView,
  type ParsedMemoryRequest
} from '@shared/ipc/schemas/memory'
import {
  ChevronRight,
  History,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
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
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { MemoryEditor } from './memory-editor'

type EditorState =
  | { kind: 'edit'; item?: MemoryItem }
  | { kind: 'forget'; item: MemoryItem }
  | { kind: 'history'; item: MemoryItem }

type ScopeFilter = 'all' | MemoryItem['scope']
type CategoryFilter = 'all' | MemoryItem['category']

const PAGE_SIZE = 15
const DEFAULT_MEMORY_ERROR = 'Could not update memory. Refresh and try again.'

const topicOptions = Array.from({ length: MAX_RECALLED_TOPICS + 1 }, (_, index) => ({
  label: String(index),
  value: String(index)
}))

const scopeFilterOptions: readonly { value: ScopeFilter; label: string }[] = [
  { value: 'all', label: 'All scopes' },
  { value: 'user', label: 'User' },
  { value: 'project', label: 'Project' }
]

const categoryFilterOptions: readonly { value: CategoryFilter; label: string }[] = [
  { value: 'all', label: 'All categories' },
  { value: 'user', label: 'Preference' },
  { value: 'feedback', label: 'Feedback' },
  { value: 'project', label: 'Project' },
  { value: 'reference', label: 'Reference' }
]

const taskPhaseOptions: readonly SegmentedOption<MemoryTaskPhase>[] = [
  { value: 'focused_execution', label: 'Focused execution' },
  { value: 'planning_or_qa', label: 'Planning & Q&A' },
  { value: 'verification', label: 'Verification' }
]

const categoryLabels = {
  user: 'Preference',
  feedback: 'Feedback',
  project: 'Project',
  reference: 'Reference'
} as const satisfies Record<MemoryItem['category'], string>

const exceptionDriftBadges = {
  moved: { label: 'Moved', variant: 'warning' },
  changed: { label: 'Changed', variant: 'warning' },
  unresolved: { label: 'Unresolved', variant: 'warning' },
  missing: { label: 'Missing file', variant: 'destructive' }
} as const satisfies Record<
  Exclude<MemoryDriftState, 'fresh' | 'unverified'>,
  { label: string; variant: 'warning' | 'destructive' }
>

function formatProvenance(sourceKind?: 'user' | 'assistant'): string {
  if (sourceKind === 'user') return 'Added by you'
  if (sourceKind === 'assistant') return 'Saved by Mico'
  return 'Unknown source'
}

function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function MemoryHistoryDialog({
  item,
  projectId,
  onClose,
  onRolledBack
}: {
  item: MemoryItem
  projectId?: string
  onClose: () => void
  onRolledBack: (record: MemoryItem, settings: MemoryPreferences) => void
}): React.JSX.Element {
  const [versions, setVersions] = React.useState<MemoryVersionView[]>()
  const [currentRevision, setCurrentRevision] = React.useState(item.revision)
  const [rollingBackRev, setRollingBackRev] = React.useState<number | null>(null)
  const [error, setError] = React.useState<string>()

  React.useEffect(() => {
    let active = true
    void window.api.memory
      .manage({
        action: 'history',
        projectId,
        scope: item.scope,
        key: item.key,
        limit: 50
      })
      .then(
        (result) => {
          if (!active) return
          if (result.kind === 'history') {
            setVersions(result.versions)
            setCurrentRevision(result.currentRevision)
          }
        },
        (reason) => {
          if (active) setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
        }
      )
    return () => {
      active = false
    }
  }, [item.key, item.scope, projectId])

  const rollback = async (targetRevision: number): Promise<void> => {
    setRollingBackRev(targetRevision)
    setError(undefined)
    try {
      const result = await window.api.memory.manage({
        action: 'rollback',
        projectId,
        scope: item.scope,
        key: item.key,
        targetRevision
      })
      if (result.kind === 'rolled-back') {
        onRolledBack(result.record, result.settings)
        onClose()
      }
    } catch (reason) {
      setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
    } finally {
      setRollingBackRev(null)
    }
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && rollingBackRev === null) onClose()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-xl">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            Version history for {item.key}
          </DialogTitle>
          <DialogDescription>Restore an earlier version of this memory.</DialogDescription>
        </DialogHeader>
        <DialogBody className="-mx-(--dialog-p) space-y-3 px-(--dialog-p) py-1">
          {error ? <SettingsAlert>{error}</SettingsAlert> : null}
          {!versions ? (
            <SettingsRowsSkeleton
              className="-mx-(--dialog-p)"
              label="Loading memory history"
              rows={3}
            />
          ) : versions.length === 0 ? (
            <p className="py-8 text-center text-sm text-text-secondary">
              No version history found.
            </p>
          ) : (
            <div className="divide-y divide-border-hairline border-t border-border-hairline">
              {versions.map((version) => {
                const isCurrent = version.revision === currentRevision
                return (
                  <div className="space-y-1.5 py-3.5 last:pb-0" key={version.revision}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-text-tertiary tabular-nums">
                        <span className="font-medium text-text-secondary">
                          Version {version.revision}
                          {isCurrent ? ' (current)' : ''}
                        </span>
                        <span>{formatTimestamp(version.recordedAt)}</span>
                        <span>{formatProvenance(version.provenance?.sourceKind)}</span>
                      </div>
                      {!isCurrent ? (
                        <Button
                          disabled={rollingBackRev !== null}
                          ink={false}
                          onClick={() => void rollback(version.revision)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          {rollingBackRev === version.revision ? (
                            <Spinner />
                          ) : (
                            <RotateCcw className="size-3" />
                          )}
                          Restore
                        </Button>
                      ) : null}
                    </div>
                    <p className="text-sm font-medium text-text-primary wrap-anywhere">
                      {version.summary}
                    </p>
                    <p className="line-clamp-3 whitespace-pre-wrap text-xs leading-relaxed text-text-secondary wrap-anywhere">
                      {version.content}
                    </p>
                  </div>
                )
              })}
            </div>
          )}
        </DialogBody>
        <DialogFooter className="mt-4">
          <Button
            disabled={rollingBackRev !== null}
            ink={false}
            onClick={onClose}
            size="sm"
            type="button"
            variant="ghost"
          >
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function MemorySettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const [projects, setProjects] = React.useState<WorkspaceProject[]>()
  const [error, setError] = React.useState<string>()
  const [projectId, setProjectId] = React.useState(initialProjectId)
  const [retry, setRetry] = React.useState(0)

  React.useEffect(() => {
    let active = true
    void window.api.workspaces.list().then(
      (result) => {
        if (active) setProjects(result)
      },
      (reason) => {
        if (active) setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
      }
    )
    return () => {
      active = false
    }
  }, [retry])

  const project =
    projects?.find((candidate) => candidate.id === projectId) ??
    projects?.find((candidate) => candidate.isDefault) ??
    projects?.[0]

  const workspaceSelectOptions = React.useMemo(
    () =>
      projects
        ? projectOptions(projects)
            .slice(1)
            .map((option) => ({
              value: option.value,
              label: <span className="block max-w-40 truncate">{option.label}</span>
            }))
        : [],
    [projects]
  )

  return (
    <SettingsPageShell
      actions={
        project && workspaceSelectOptions.length > 1 ? (
          <RadioSelect
            align="end"
            aria-label="Memory workspace"
            ink={false}
            onValueChange={setProjectId}
            options={workspaceSelectOptions}
            value={project.id}
          />
        ) : undefined
      }
      description="Review saved user and project memories and tune automatic recall."
      title="Memory"
    >
      {error ? (
        <SettingsAlert
          action={
            <Button
              ink={false}
              onClick={() => {
                setRetry((current) => current + 1)
                setError(undefined)
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              Retry
            </Button>
          }
        >
          {error}
        </SettingsAlert>
      ) : null}
      {projects ? (
        <MemoryCatalog key={project?.id} project={project} />
      ) : !error ? (
        <SettingsSectionCard aria-label="Loading workspaces" padded={false}>
          <SettingsRowsSkeleton label="Loading workspaces" />
        </SettingsSectionCard>
      ) : null}
    </SettingsPageShell>
  )
}

function MemoryCatalog({ project }: { project?: WorkspaceProject }): React.JSX.Element {
  const projectId = project?.id
  const [settings, setSettings] = React.useState<MemoryPreferences>()
  const [records, setRecords] = React.useState<MemoryItem[]>([])
  const [scopeCounts, setScopeCounts] = React.useState<{ user: number; project: number }>({
    user: 0,
    project: 0
  })
  const [hasMore, setHasMore] = React.useState(false)
  const [loaded, setLoaded] = React.useState(false)
  const [preview, setPreview] = React.useState<MemoryPreviewItem[]>()
  const [query, setQuery] = React.useState('')
  const [debouncedQuery, setDebouncedQuery] = React.useState('')
  const [prompt, setPrompt] = React.useState('')
  const [taskPhase, setTaskPhase] = React.useState<MemoryTaskPhase>('planning_or_qa')
  const [scope, setScope] = React.useState<ScopeFilter>('all')
  const [category, setCategory] = React.useState<CategoryFilter>('all')
  const [pinnedOnly, setPinnedOnly] = React.useState(false)
  const [editor, setEditor] = React.useState<EditorState>()
  const [busy, setBusy] = React.useState(false)
  const [verifyingDrift, setVerifyingDrift] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const [notice, setNotice] = React.useState<string>()
  const [reloadTick, setReloadTick] = React.useState(0)

  const autoRecallId = React.useId()
  const projectMemoriesId = React.useId()
  const fileRemindersId = React.useId()

  React.useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) return
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed)
    }, 200)
    return () => window.clearTimeout(timer)
  }, [query])

  const effectiveSearch = query.trim() ? debouncedQuery : ''

  const buildListRequest = React.useCallback(
    (offset: number): Extract<ParsedMemoryRequest, { action: 'list' }> => {
      const req: Extract<ParsedMemoryRequest, { action: 'list' }> = {
        action: 'list',
        projectId,
        limit: PAGE_SIZE,
        offset,
        verifyDrift: false
      }
      if (scope !== 'all') req.scope = scope
      if (category !== 'all') req.category = category
      if (pinnedOnly) req.pinnedOnly = true
      if (effectiveSearch) req.search = effectiveSearch
      return req
    },
    [category, effectiveSearch, pinnedOnly, projectId, scope]
  )

  React.useEffect(() => {
    let active = true
    void window.api.memory
      .manage(buildListRequest(0))
      .then(
        (result) => {
          if (!active) return
          if (result.kind === 'page') {
            setSettings(result.settings)
            setRecords(result.records)
            setScopeCounts(result.scopeCounts)
            setHasMore(result.hasMore)
            setLoaded(true)
            setError(undefined)
          }
        },
        (reason) => {
          if (active) setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
        }
      )
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [buildListRequest, reloadTick])

  const loadMore = async (): Promise<void> => {
    if (busy || !hasMore) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await window.api.memory.manage(buildListRequest(records.length))
      if (result.kind === 'page') {
        setSettings(result.settings)
        setScopeCounts(result.scopeCounts)
        setHasMore(result.hasMore)
        setRecords((current) => {
          const seen = new Set(current.map((item) => `${item.scope}:${item.key}`))
          const appended = result.records.filter((item) => !seen.has(`${item.scope}:${item.key}`))
          return [...current, ...appended]
        })
      }
    } catch (reason) {
      setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
    } finally {
      setBusy(false)
    }
  }

  const mutate = async (request: ParsedMemoryRequest): Promise<void> => {
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const result = await window.api.memory.manage({ ...request, projectId })
      if (result.kind === 'settings') {
        setSettings(result.settings)
      } else if (result.kind === 'preview') {
        setSettings(result.settings)
        setPreview(result.preview)
      } else if (result.kind === 'saved') {
        setSettings(result.settings)
        setEditor(undefined)
        setReloadTick((tick) => tick + 1)
      } else if (result.kind === 'forgotten') {
        if (result.relatedActiveKeys?.length) {
          setNotice(
            `Memory removed. Related memories are still active: ${result.relatedActiveKeys.join(', ')}.`
          )
        }
        setSettings(result.settings)
        setEditor(undefined)
        setReloadTick((tick) => tick + 1)
      }
    } catch (reason) {
      setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
    } finally {
      setBusy(false)
    }
  }

  const linkedRecords = React.useMemo(
    () => records.filter((item) => Boolean(item.evidence?.length)),
    [records]
  )

  const verifyVisibleDrift = async (): Promise<void> => {
    const targets = linkedRecords.slice(0, 50).map((item) => ({ scope: item.scope, key: item.key }))
    if (targets.length === 0) return
    setVerifyingDrift(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const result = await window.api.memory.manage({
        action: 'verify',
        projectId,
        targets
      })
      if (result.kind === 'verified') {
        const byId = new Map<string, MemoryDriftResult>(
          result.results.map((entry) => [`${entry.scope}:${entry.key}`, entry])
        )
        setRecords((current) =>
          current.map((item) => {
            const match = byId.get(`${item.scope}:${item.key}`)
            if (!match) return item
            return {
              ...item,
              driftState: match.driftState,
              driftDetail: match.driftDetail,
              resolvedFilePath: match.resolvedFilePath,
              resolvedSymbol: match.resolvedSymbol
            }
          })
        )
        const drifted = result.results.filter(
          (entry) => entry.driftState !== 'fresh' && entry.driftState !== 'unverified'
        ).length
        const loadedOnlyNote =
          hasMore || linkedRecords.length > 50
            ? ' Only currently loaded pages were verified; load more to check remaining memories.'
            : ''
        setNotice(
          drifted > 0
            ? `Checked ${result.results.length} linked memories. ${drifted} flagged for review.${loadedOnlyNote}`
            : `Checked ${result.results.length} linked memories. All linked files are up to date.${loadedOnlyNote}`
        )
      }
    } catch (reason) {
      setError(cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR))
    } finally {
      setVerifyingDrift(false)
    }
  }

  const closeEditor = (): void => {
    setEditor(undefined)
    setError(undefined)
  }

  const refreshButton = (
    <IconTooltipButton
      disabled={busy}
      icon={
        <RefreshCw
          aria-hidden="true"
          className={busy ? 'size-3.5 animate-spin motion-reduce:animate-none' : 'size-3.5'}
        />
      }
      ink={false}
      label="Refresh memories"
      onClick={() => setReloadTick((tick) => tick + 1)}
      size="icon-sm"
      type="button"
      variant="outline"
    />
  )

  if (!loaded || !settings) {
    return error ? (
      <SettingsAlert action={refreshButton}>{error}</SettingsAlert>
    ) : (
      <SettingsSectionCard aria-label="Loading memories" padded={false}>
        <SettingsRowsSkeleton label="Loading memories" />
      </SettingsSectionCard>
    )
  }

  const configure = (patch: Partial<MemoryPreferences>): void => {
    void mutate({ action: 'configure', settings: { ...settings, ...patch } })
  }

  const recallAdvancedCount =
    (settings.fileReminders !== true ? 1 : 0) + (settings.topics !== MAX_RECALLED_TOPICS ? 1 : 0)

  const totalMemories = scopeCounts.user + scopeCounts.project

  return (
    <TooltipProvider delayDuration={350}>
      {error && !editor ? <SettingsAlert action={refreshButton}>{error}</SettingsAlert> : null}
      {notice ? (
        <SettingsAlert role="status" variant="info">
          {notice}
        </SettingsAlert>
      ) : null}

      <div
        className="rounded-xl transition-shadow duration-300 ease-ll-out data-[anchor-highlight=true]:ring-2 data-[anchor-highlight=true]:ring-brand/60 data-[anchor-highlight=true]:ring-offset-4 data-[anchor-highlight=true]:ring-offset-background motion-reduce:transition-none"
        data-settings-anchor="settings-memory-catalog"
        id="settings-memory-catalog"
      >
        <Tabs className="gap-5" defaultValue="memories" ink={false}>
          <TabsList variant="segmented">
            <TabsTrigger value="memories">Memories</TabsTrigger>
            <TabsTrigger value="preferences">Preferences</TabsTrigger>
          </TabsList>

          <TabsContent className="flex flex-col gap-7" value="memories">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              {totalMemories > 0 || query || scope !== 'all' || category !== 'all' || pinnedOnly ? (
                <div
                  aria-label="Filter memories"
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
                  role="search"
                >
                  <InputGroup
                    className="h-8 min-w-0 flex-1 basis-44 border-border-subtle bg-surface-primary shadow-none"
                    ink={false}
                  >
                    <InputGroupAddon>
                      <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
                    </InputGroupAddon>
                    <InputGroupInput
                      aria-label="Search memories"
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Search memories…"
                      value={query}
                    />
                    {query ? (
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton
                          aria-label="Clear search"
                          onClick={() => setQuery('')}
                          size="icon-xs"
                        >
                          <X aria-hidden="true" className="size-3" />
                        </InputGroupButton>
                      </InputGroupAddon>
                    ) : null}
                  </InputGroup>
                  <RadioSelect<ScopeFilter>
                    aria-label="Filter by scope"
                    ink={false}
                    onValueChange={setScope}
                    options={scopeFilterOptions}
                    value={scope}
                  />
                  <RadioSelect<CategoryFilter>
                    aria-label="Filter by category"
                    ink={false}
                    onValueChange={setCategory}
                    options={categoryFilterOptions}
                    value={category}
                  />
                  <Button
                    aria-pressed={pinnedOnly}
                    className={
                      pinnedOnly
                        ? 'border-brand-border bg-brand-surface text-brand hover:bg-brand-surface'
                        : 'bg-surface-primary'
                    }
                    ink={false}
                    onClick={() => setPinnedOnly((current) => !current)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <Pin aria-hidden="true" className="size-3.5" />
                    Pinned
                  </Button>
                </div>
              ) : (
                <div />
              )}
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {linkedRecords.length > 0 ? (
                  <Button
                    disabled={busy || verifyingDrift}
                    ink={false}
                    onClick={() => void verifyVisibleDrift()}
                    size="sm"
                    title={
                      hasMore
                        ? 'Checks linked files across currently loaded pages only.'
                        : undefined
                    }
                    type="button"
                    variant="outline"
                  >
                    {verifyingDrift ? (
                      <Spinner />
                    ) : (
                      <ShieldCheck aria-hidden="true" className="size-3.5" />
                    )}
                    Check linked files
                  </Button>
                ) : null}
                {refreshButton}
                <Button
                  disabled={busy}
                  ink={true}
                  onClick={() => {
                    setError(undefined)
                    setEditor({ kind: 'edit' })
                  }}
                  size="sm"
                  type="button"
                >
                  <Plus aria-hidden="true" />
                  Add memory
                </Button>
              </div>
            </div>

            {totalMemories === 0 && scope === 'all' ? (
              <SettingsSectionCard aria-label="Empty memories" padded={false}>
                <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
                  <EmptyHeader>
                    <EmptyTitle>No memories yet</EmptyTitle>
                    <EmptyDescription>
                      Save preferences, conventions, or project notes so Mico can recall them in
                      future conversations.
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button
                      disabled={busy}
                      ink={true}
                      onClick={() => {
                        setError(undefined)
                        setEditor({ kind: 'edit' })
                      }}
                      size="sm"
                      type="button"
                    >
                      <Plus aria-hidden="true" />
                      Add memory
                    </Button>
                  </EmptyContent>
                </Empty>
              </SettingsSectionCard>
            ) : (
              (['user', 'project'] as const).map((group) => {
                if ((scope !== 'all' && group !== scope) || (!project && group === 'project')) {
                  return null
                }

                const items = records.filter((item) => item.scope === group)
                const totalInScope = group === 'user' ? scopeCounts.user : scopeCounts.project

                return (
                  <SettingsSectionCard
                    contentClassName="divide-y divide-border-hairline overflow-hidden rounded-xl"
                    description={
                      group === 'user'
                        ? 'Shared across workspaces.'
                        : `Available in ${project?.name}.`
                    }
                    key={group}
                    padded={false}
                    title={group === 'user' ? 'User memories' : 'Project memories'}
                  >
                    {items.length === 0 ? (
                      <Empty className="rounded-none border-0 bg-transparent py-10" ink={false}>
                        <EmptyHeader>
                          <EmptyTitle>
                            {totalInScope > 0
                              ? 'No matching memories'
                              : group === 'user'
                                ? 'No user memories yet'
                                : 'No project memories yet'}
                          </EmptyTitle>
                          <EmptyDescription>
                            {totalInScope > 0
                              ? 'Try adjusting your search or filter selections.'
                              : group === 'user'
                                ? 'Save preferences or feedback to reuse across workspaces.'
                                : `Store notes and conventions specific to ${project?.name}.`}
                          </EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    ) : (
                      items.map((item) => {
                        const rejected = item.verificationState === 'rejected'
                        const driftBadge =
                          item.driftState &&
                          item.driftState !== 'fresh' &&
                          item.driftState !== 'unverified'
                            ? exceptionDriftBadges[item.driftState]
                            : undefined

                        return (
                          <div
                            className="group/memory-row flex min-w-0 cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none"
                            key={`${item.scope}:${item.key}`}
                            onClick={(event) => {
                              if (
                                event.target instanceof Element &&
                                event.target.closest('button')
                              ) {
                                return
                              }
                              if (!busy) {
                                setError(undefined)
                                setEditor({ kind: 'edit', item })
                              }
                            }}
                          >
                            <button
                              aria-label={`Edit ${item.summary}`}
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                              disabled={busy}
                              onClick={() => {
                                setError(undefined)
                                setEditor({ kind: 'edit', item })
                              }}
                              type="button"
                            >
                              <span className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                                <span className="flex flex-wrap items-center gap-1.5">
                                  {item.pinned ? (
                                    <Pin
                                      aria-hidden="true"
                                      className="size-3.5 shrink-0 text-brand"
                                    />
                                  ) : null}
                                  <span className="text-sm font-medium text-text-primary">
                                    {item.summary}
                                  </span>
                                  {rejected ? (
                                    <Badge ink={false} size="sm" variant="destructive">
                                      Rejected
                                    </Badge>
                                  ) : null}
                                  {driftBadge ? (
                                    <Badge
                                      ink={false}
                                      size="sm"
                                      title={item.driftDetail}
                                      variant={driftBadge.variant}
                                    >
                                      {driftBadge.label}
                                    </Badge>
                                  ) : null}
                                </span>
                                <span className="line-clamp-2 block whitespace-pre-wrap text-[13px] leading-relaxed text-text-secondary">
                                  {item.content}
                                </span>
                                {item.driftDetail && driftBadge ? (
                                  <span className="block text-xs text-warning">
                                    {item.driftDetail}
                                  </span>
                                ) : null}
                                <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-tertiary">
                                  <span className="font-mono text-[11px] text-text-secondary">
                                    {item.key}
                                  </span>
                                  <span>{categoryLabels[item.category]}</span>
                                  <span>{formatProvenance(item.provenance?.sourceKind)}</span>
                                </span>
                              </span>
                              <ChevronRight
                                aria-hidden="true"
                                className="size-3.5 shrink-0 text-text-tertiary transition-colors duration-150 ease-ll-out group-hover/memory-row:text-text-secondary motion-reduce:transition-none"
                              />
                            </button>
                            <div className="flex shrink-0 items-center gap-1">
                              <IconTooltipButton
                                className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
                                disabled={busy}
                                icon={<History aria-hidden="true" className="size-3.5" />}
                                ink={false}
                                label={`History for ${item.summary}`}
                                onClick={() => {
                                  setError(undefined)
                                  setEditor({ kind: 'history', item })
                                }}
                                size="icon-sm"
                                tooltip="Version history"
                                type="button"
                                variant="ghost"
                              />
                              <IconTooltipButton
                                className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-ll-out hover:bg-danger-surface hover:text-danger motion-reduce:transition-none"
                                disabled={busy}
                                icon={<Trash2 aria-hidden="true" className="size-3.5" />}
                                ink={false}
                                label={`Forget ${item.summary}`}
                                onClick={() => {
                                  setError(undefined)
                                  setEditor({ kind: 'forget', item })
                                }}
                                size="icon-sm"
                                tooltip="Forget memory"
                                type="button"
                                variant="ghost"
                              />
                            </div>
                          </div>
                        )
                      })
                    )}
                  </SettingsSectionCard>
                )
              })
            )}

            {hasMore ? (
              <div className="flex justify-center">
                <Button
                  disabled={busy}
                  ink={false}
                  onClick={() => void loadMore()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {busy ? <Spinner /> : null}
                  Show more
                </Button>
              </div>
            ) : null}
          </TabsContent>

          <TabsContent className="flex flex-col gap-7" value="preferences">
            <SettingsSectionCard
              contentClassName={settingsRowListClass}
              description="Applies across all workspaces. Explicit memory tools remain available."
              padded={false}
              title="Automatic recall"
            >
              <SettingsRow
                help="Automatically include relevant user preferences and rules at the start of a new turn."
                htmlFor={autoRecallId}
                title="Include memories in new turns"
              >
                <Toggle
                  aria-label="Include memories in new turns"
                  checked={settings.automatic}
                  disabled={busy}
                  id={autoRecallId}
                  ink={false}
                  onCheckedChange={(automatic) => configure({ automatic })}
                />
              </SettingsRow>
              {settings.automatic ? (
                <>
                  <SettingsRow
                    help="Include workspace-specific notes alongside your user memories."
                    htmlFor={projectMemoriesId}
                    title="Include project memories"
                  >
                    <Toggle
                      aria-label="Include project memories"
                      checked={settings.project}
                      disabled={busy}
                      id={projectMemoriesId}
                      ink={false}
                      onCheckedChange={(value) => configure({ project: value })}
                    />
                  </SettingsRow>
                  <SettingsAdvancedDisclosure
                    customizedCount={recallAdvancedCount}
                    onReset={() => configure({ fileReminders: true, topics: MAX_RECALLED_TOPICS })}
                    resetDisabled={busy}
                    resetLabel="Reset recall tuning"
                    title="Recall tuning"
                  >
                    {settings.project ? (
                      <SettingsRow
                        help="Surface linked memory reminders when reading or editing matching files."
                        htmlFor={fileRemindersId}
                        title="File-targeted reminders"
                      >
                        <Toggle
                          aria-label="File-targeted reminders"
                          checked={settings.fileReminders}
                          disabled={busy}
                          id={fileRemindersId}
                          ink={false}
                          onCheckedChange={(fileReminders) => configure({ fileReminders })}
                        />
                      </SettingsRow>
                    ) : null}
                    <SettingsRow
                      help="Pinned rules and preferences are included separately."
                      title="Maximum related topics"
                    >
                      <RadioSelect
                        align="end"
                        aria-label="Maximum related topics"
                        disabled={busy}
                        ink={false}
                        onValueChange={(value) => configure({ topics: Number(value) })}
                        options={topicOptions}
                        value={String(settings.topics)}
                      />
                    </SettingsRow>
                  </SettingsAdvancedDisclosure>
                </>
              ) : null}
            </SettingsSectionCard>

            <SettingsSectionCard
              contentClassName="space-y-3.5"
              description="Check which memories match a sample message and task phase without changing recall counts."
              title="Test recall"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-text-secondary">Task phase</span>
                <SettingsSegmentedControl
                  aria-label="Test recall task phase"
                  disabled={busy}
                  onValueChange={(nextPhase) => {
                    setTaskPhase(nextPhase)
                    if (preview) setPreview(undefined)
                  }}
                  options={taskPhaseOptions}
                  value={taskPhase}
                />
              </div>
              <form
                className="flex flex-wrap items-center gap-2 sm:flex-nowrap"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (!busy) void mutate({ action: 'preview', query: prompt, taskPhase })
                }}
              >
                <InputGroup
                  className="min-w-0 flex-1 border-border-subtle bg-surface-primary shadow-none"
                  ink={false}
                >
                  <InputGroupAddon>
                    <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
                  </InputGroupAddon>
                  <InputGroupInput
                    aria-label="Sample message"
                    disabled={busy}
                    maxLength={4096}
                    onChange={(event) => {
                      setPrompt(event.target.value)
                      if (preview) setPreview(undefined)
                    }}
                    placeholder="How do I build this project?"
                    value={prompt}
                  />
                </InputGroup>
                <Button
                  className="h-8 shrink-0"
                  disabled={busy}
                  ink={false}
                  size="sm"
                  type="submit"
                  variant="outline"
                >
                  Test recall
                </Button>
              </form>
              {preview ? (
                <div className="border-t border-border-hairline pt-3" role="status">
                  {preview.length === 0 ? (
                    <p className="text-sm text-text-secondary">
                      {settings.automatic ? 'No memories matched.' : 'Automatic recall is off.'}
                    </p>
                  ) : (
                    <ul className="divide-y divide-border-hairline">
                      {preview.map((item) => (
                        <li
                          className="flex flex-wrap items-center gap-x-2.5 gap-y-1 py-2 first:pt-0 last:pb-0"
                          key={`${item.scope}:${item.key}`}
                        >
                          {item.pinned ? (
                            <Pin aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
                          ) : null}
                          <span className="font-mono text-xs text-text-tertiary">
                            {item.scope}/{item.key}
                          </span>
                          <span className="min-w-0 flex-1 text-sm text-text-primary wrap-anywhere">
                            {item.summary}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
            </SettingsSectionCard>
          </TabsContent>
        </Tabs>
      </div>

      {editor?.kind === 'edit' ? (
        <MemoryEditor
          busy={busy}
          error={error}
          item={editor.item}
          onCancel={closeEditor}
          onSave={(request) => void mutate(request)}
          workspaceName={project?.name}
        />
      ) : null}

      {editor?.kind === 'history' ? (
        <MemoryHistoryDialog
          item={editor.item}
          onClose={closeEditor}
          onRolledBack={(_record, nextSettings) => {
            setSettings(nextSettings)
            setReloadTick((tick) => tick + 1)
          }}
          projectId={projectId}
        />
      ) : null}

      {editor?.kind === 'forget' ? (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) closeEditor()
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Forget this {editor.item.scope} memory?</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">
                {editor.item.summary} This removes the saved note. Previous conversations keep their
                history.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {error ? <SettingsAlert>{error}</SettingsAlert> : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy} ink={false}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={busy}
                ink={false}
                onClick={(event) => {
                  event.preventDefault()
                  void mutate({
                    action: 'forget',
                    scope: editor.item.scope,
                    key: editor.item.key,
                    expectedRevision: editor.item.revision
                  })
                }}
                variant="destructive"
              >
                Forget memory
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </TooltipProvider>
  )
}

export { MemorySettings }
