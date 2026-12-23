import type {
  MemoryDriftState,
  MemoryKnowledgeClass,
  MemoryTaskPhase
} from '@mico/coding-agent/contracts'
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
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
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
  type MemoryPreviewItem,
  type MemorySettings as MemoryPreferences,
  type MemoryVersionView,
  type ParsedMemoryRequest
} from '@shared/ipc/schemas/memory'
import {
  Brain,
  History,
  Pencil,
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
import { MemoryEditor } from './memory-editor'

type EditorState =
  | { kind: 'edit'; item?: MemoryItem }
  | { kind: 'forget'; item: MemoryItem }
  | { kind: 'history'; item: MemoryItem }

type ScopeFilter = 'all' | MemoryItem['scope']
type CategoryFilter = 'all' | MemoryItem['category']

const PAGE_SIZE = 50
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

const knowledgeClassLabels = {
  constraint: 'Constraint',
  procedural: 'Procedural',
  belief: 'Belief',
  preference: 'Preference',
  episodic: 'Episodic'
} as const satisfies Record<MemoryKnowledgeClass, string>

interface BadgeMeta {
  label: string
  variant: 'success' | 'warning' | 'destructive' | 'secondary' | 'outline'
  className?: string
}

const verificationBadges = {
  verified: { label: 'Verified', variant: 'success' },
  rejected: { label: 'Rejected', variant: 'destructive' },
  unverified: {
    label: 'Unverified',
    variant: 'outline',
    className: 'border-border-hairline text-text-tertiary'
  }
} as const satisfies Record<NonNullable<MemoryItem['verificationState']>, BadgeMeta>

const driftBadges = {
  fresh: { label: 'Fresh', variant: 'success' },
  moved: { label: 'Moved', variant: 'warning' },
  changed: { label: 'Changed', variant: 'warning' },
  unresolved: { label: 'Unresolved', variant: 'warning' },
  missing: { label: 'Missing file', variant: 'destructive' },
  unverified: {
    label: 'Unchecked',
    variant: 'outline',
    className: 'border-border-hairline text-text-tertiary'
  }
} as const satisfies Record<MemoryDriftState, BadgeMeta>

function formatProvenance(sourceKind?: 'user' | 'assistant'): string {
  if (sourceKind === 'user') return 'Added by you'
  if (sourceKind === 'assistant') return 'Saved by Mico'
  return 'Unknown source'
}

function formatMemoryDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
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
          if (active) setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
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
      setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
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
            Version history · {item.key}
          </DialogTitle>
          <DialogDescription>
            Inspect prior MVCC revisions and restore an earlier version as a new revision.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="-mx-(--dialog-p) space-y-3 px-(--dialog-p) py-1">
          {error ? <SettingsAlert>{error}</SettingsAlert> : null}
          {!versions ? (
            <div className="flex min-h-32 items-center justify-center">
              <Spinner aria-label="Loading memory history" />
            </div>
          ) : versions.length === 0 ? (
            <p className="py-8 text-center text-sm text-text-secondary">
              No revision history found.
            </p>
          ) : (
            <div className="divide-y divide-border-hairline rounded-xl border border-border-hairline bg-surface-well">
              {versions.map((version) => {
                const isCurrent = version.revision === currentRevision
                return (
                  <div className="space-y-1.5 px-4 py-3" key={version.revision}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          className="font-mono text-[11px] tabular-nums"
                          ink={false}
                          size="sm"
                          variant={isCurrent ? 'secondary' : 'outline'}
                        >
                          v{version.revision}
                        </Badge>
                        {isCurrent ? (
                          <Badge ink={false} size="sm" variant="success">
                            Current
                          </Badge>
                        ) : null}
                        <span className="text-xs text-text-tertiary tabular-nums">
                          {formatTimestamp(version.recordedAt)}
                        </span>
                        <span className="text-xs text-text-tertiary">
                          · {formatProvenance(version.provenance?.sourceKind)}
                        </span>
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
                          Restore v{version.revision}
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
        if (active) setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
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

  return (
    <SettingsPageShell
      actions={
        project && projects ? (
          <RadioSelect
            align="end"
            aria-label="Memory workspace"
            ink={false}
            onValueChange={setProjectId}
            options={projects.map((candidate) => ({
              value: candidate.id,
              label: <span className="block max-w-40 truncate">{candidate.name}</span>
            }))}
            value={project.id}
          />
        ) : undefined
      }
      description="Manage local knowledge, guardrails, drift checks, and version history."
      icon={<Brain />}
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
        <div className="flex min-h-40 items-center justify-center">
          <Spinner aria-label="Loading workspaces" />
        </div>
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
      const trimmedSearch = query.trim()
      if (trimmedSearch) req.search = trimmedSearch
      return req
    },
    [category, pinnedOnly, projectId, query, scope]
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
          if (active) setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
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
      setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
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
        setSettings(result.settings)
        setEditor(undefined)
        setReloadTick((tick) => tick + 1)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
    } finally {
      setBusy(false)
    }
  }

  const verifyVisibleDrift = async (): Promise<void> => {
    const targets = records
      .filter((item) => Boolean(item.evidence?.length))
      .slice(0, 50)
      .map((item) => ({ scope: item.scope, key: item.key }))
    if (targets.length === 0) {
      setNotice('None of the loaded memories have linked files to verify.')
      return
    }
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
        setNotice(
          drifted > 0
            ? `Verified ${result.results.length} linked memories · ${drifted} flagged for review.`
            : `Verified ${result.results.length} linked memories · all fresh.`
        )
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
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
      <div className="flex min-h-40 items-center justify-center">
        <Spinner aria-label="Loading memories" />
      </div>
    )
  }

  const configure = (patch: Partial<MemoryPreferences>): void => {
    void mutate({ action: 'configure', settings: { ...settings, ...patch } })
  }

  const recallAdvancedCount =
    (settings.fileReminders !== true ? 1 : 0) + (settings.topics !== MAX_RECALLED_TOPICS ? 1 : 0)

  return (
    <TooltipProvider delayDuration={350}>
      {error && !editor ? <SettingsAlert action={refreshButton}>{error}</SettingsAlert> : null}
      {notice ? (
        <SettingsAlert role="status" variant="info">
          {notice}
        </SettingsAlert>
      ) : null}

      <Tabs className="gap-5" defaultValue="memories" ink={false}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList variant="segmented">
            <TabsTrigger value="memories">Memories</TabsTrigger>
            <TabsTrigger value="preferences">Preferences</TabsTrigger>
          </TabsList>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={busy || verifyingDrift || records.length === 0}
              ink={false}
              onClick={() => void verifyVisibleDrift()}
              size="sm"
              type="button"
              variant="outline"
            >
              {verifyingDrift ? (
                <Spinner />
              ) : (
                <ShieldCheck aria-hidden="true" className="size-3.5" />
              )}
              Verify drift
            </Button>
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

        <TabsContent className="flex flex-col gap-6" value="memories">
          <div
            aria-label="Filter memories"
            className="flex flex-wrap items-center gap-2.5 rounded-xl border border-border-hairline bg-surface-well p-2.5"
            role="search"
          >
            <InputGroup
              className="min-w-0 flex-1 basis-48 border-border-subtle bg-surface-primary shadow-none"
              ink={false}
            >
              <InputGroupAddon>
                <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
              </InputGroupAddon>
              <InputGroupInput
                aria-label="Search memories"
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search memories..."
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

          {(['user', 'project'] as const).map((group) => {
            if ((scope !== 'all' && group !== scope) || (!project && group === 'project')) {
              return null
            }

            const items = records.filter((item) => item.scope === group)
            const totalInScope = group === 'user' ? scopeCounts.user : scopeCounts.project

            return (
              <SettingsSectionCard
                action={
                  <Badge
                    className="border-border-hairline bg-surface-primary font-mono text-[11px] text-text-secondary tabular-nums"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    {totalInScope.toLocaleString()} {totalInScope === 1 ? 'memory' : 'memories'}
                  </Badge>
                }
                contentClassName="divide-y divide-border-hairline overflow-hidden rounded-xl"
                description={
                  group === 'user' ? 'Shared across workspaces.' : `Available in ${project?.name}.`
                }
                key={group}
                padded={false}
                title={group === 'user' ? 'User memories' : 'Project memories'}
              >
                {items.length === 0 ? (
                  <Empty className="rounded-none border-0 bg-transparent py-10" ink={false}>
                    <EmptyHeader>
                      <EmptyMedia
                        className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                        ink={false}
                        variant="icon"
                      >
                        <Brain aria-hidden="true" />
                      </EmptyMedia>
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
                            ? 'Save personal preferences or feedback to reuse across workspaces.'
                            : `Store notes and conventions specific to ${project?.name}.`}
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                ) : (
                  items.map((item) => {
                    const verification = verificationBadges[item.verificationState ?? 'unverified']
                    const drift = item.driftState ? driftBadges[item.driftState] : undefined

                    return (
                      <div
                        className="flex min-w-0 items-start justify-between gap-4 px-4 py-3.5 transition-colors duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none"
                        key={`${item.scope}:${item.key}`}
                      >
                        <div className="min-w-0 flex-1 space-y-1.5 wrap-anywhere">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="text-sm font-semibold text-text-primary">
                              {item.summary}
                            </p>
                            {item.pinned ? (
                              <Badge
                                className="border-brand-border bg-brand-surface text-brand"
                                ink={false}
                                size="sm"
                                variant="outline"
                              >
                                <Pin aria-hidden="true" className="size-2.5" />
                                Pinned
                              </Badge>
                            ) : null}
                            {item.enforcement === 'hard_guardrail' ? (
                              <Badge ink={false} size="sm" variant="warning">
                                Hard guardrail
                              </Badge>
                            ) : null}
                            <Badge
                              className="border-border-hairline bg-surface-well text-text-secondary"
                              ink={false}
                              size="sm"
                              variant="outline"
                            >
                              {categoryLabels[item.category]}
                            </Badge>
                            {item.knowledgeClass ? (
                              <Badge ink={false} size="sm" variant="secondary">
                                {knowledgeClassLabels[item.knowledgeClass]}
                              </Badge>
                            ) : null}
                            <Badge
                              className={
                                'className' in verification ? verification.className : undefined
                              }
                              ink={false}
                              size="sm"
                              variant={verification.variant}
                            >
                              {verification.label}
                            </Badge>
                            {drift && item.driftState !== 'unverified' ? (
                              <Badge
                                className={'className' in drift ? drift.className : undefined}
                                ink={false}
                                size="sm"
                                title={item.driftDetail}
                                variant={drift.variant}
                              >
                                {drift.label}
                              </Badge>
                            ) : null}
                          </div>
                          <p className="line-clamp-2 whitespace-pre-wrap text-[13px] leading-relaxed text-text-secondary">
                            {item.content}
                          </p>
                          {item.driftDetail &&
                          item.driftState &&
                          item.driftState !== 'fresh' &&
                          item.driftState !== 'unverified' ? (
                            <p className="text-xs text-warning">{item.driftDetail}</p>
                          ) : null}
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-xs text-text-tertiary">
                            <span className="rounded bg-inline-code px-1.5 py-0.5 font-mono text-[11px] text-text-secondary">
                              {item.key}
                            </span>
                            <span>{formatProvenance(item.provenance?.sourceKind)}</span>
                            <span className="font-mono text-[11px] tabular-nums">
                              v{item.revision}
                            </span>
                            <time
                              className="tabular-nums"
                              dateTime={new Date(item.updatedAt).toISOString()}
                            >
                              {formatMemoryDate(item.updatedAt)}
                            </time>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1 pt-0.5">
                          <IconTooltipButton
                            className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-out hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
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
                            className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-out hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
                            disabled={busy}
                            icon={<Pencil aria-hidden="true" className="size-3.5" />}
                            ink={false}
                            label={`Edit ${item.summary}`}
                            onClick={() => {
                              setError(undefined)
                              setEditor({ kind: 'edit', item })
                            }}
                            size="icon-sm"
                            tooltip="Edit memory"
                            type="button"
                            variant="ghost"
                          />
                          <IconTooltipButton
                            className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-out hover:bg-danger-surface hover:text-danger motion-reduce:transition-none"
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
          })}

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
                Load more memories
              </Button>
            </div>
          ) : null}
        </TabsContent>

        <TabsContent className="flex flex-col gap-6" value="preferences">
          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            description="Applies across all workspaces. Explicit memory tools remain available."
            padded={false}
            title="Automatic recall"
          >
            <SettingsRow
              help="Automatically surface relevant user preferences and guardrails at the start of a new turn."
              title="Include memories in new turns"
            >
              <Toggle
                aria-label="Include memories in new turns"
                checked={settings.automatic}
                disabled={busy}
                ink={false}
                onCheckedChange={(automatic) => configure({ automatic })}
              />
            </SettingsRow>
            <SettingsRow
              help="Include workspace-specific notes alongside your global memories."
              title="Include project memories"
            >
              <Toggle
                aria-label="Include project memories"
                checked={settings.project}
                disabled={busy || !settings.automatic}
                ink={false}
                onCheckedChange={(value) => configure({ project: value })}
              />
            </SettingsRow>
            <SettingsAdvancedDisclosure
              customizedCount={recallAdvancedCount}
              onReset={() => configure({ fileReminders: true, topics: MAX_RECALLED_TOPICS })}
              resetDisabled={busy}
              resetLabel="Reset recall tuning"
              summary={`File reminders on · up to ${MAX_RECALLED_TOPICS} topics`}
              title="Recall tuning"
            >
              <SettingsRow
                help="Surface file-anchored memory reminders when Mico reads or edits matching files."
                title="File-targeted reminders"
              >
                <Toggle
                  aria-label="File-targeted reminders"
                  checked={settings.fileReminders}
                  disabled={busy || !settings.automatic || !settings.project}
                  ink={false}
                  onCheckedChange={(fileReminders) => configure({ fileReminders })}
                />
              </SettingsRow>
              <SettingsRow
                help="Preferences and pinned guardrails are recalled separately."
                title="Maximum related topics"
              >
                <RadioSelect
                  align="end"
                  aria-label="Maximum related topics"
                  disabled={busy || !settings.automatic}
                  ink={false}
                  onValueChange={(value) => configure({ topics: Number(value) })}
                  options={topicOptions}
                  value={String(settings.topics)}
                />
              </SettingsRow>
            </SettingsAdvancedDisclosure>
          </SettingsSectionCard>

          <SettingsSectionCard
            action={
              <Badge ink={false} size="sm" variant="secondary">
                Read-only preview
              </Badge>
            }
            contentClassName="space-y-3.5"
            description="Test which memories match a sample message and task phase without incrementing recall counts."
            title="Preview recall"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-secondary">Task phase</span>
              <SettingsSegmentedControl
                aria-label="Preview task phase"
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
                Preview
              </Button>
            </form>
            {preview ? (
              <div
                className="rounded-lg border border-border-hairline bg-surface-well p-3.5"
                role="status"
              >
                {preview.length === 0 ? (
                  <p className="text-sm text-text-secondary">
                    {settings.automatic ? 'No summaries selected.' : 'Automatic recall is off.'}
                  </p>
                ) : (
                  <ul className="divide-y divide-border-hairline">
                    {preview.map((item) => (
                      <li
                        className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 first:pt-0 last:pb-0"
                        key={`${item.scope}:${item.key}`}
                      >
                        <Badge
                          className="border-border-hairline bg-surface-primary font-mono text-[11px] text-text-secondary"
                          ink={false}
                          size="sm"
                          variant="outline"
                        >
                          {item.scope}/{item.key}
                        </Badge>
                        {item.pinned ? (
                          <Badge ink={false} size="sm" variant="secondary">
                            Pinned
                          </Badge>
                        ) : null}
                        {item.knowledgeClass ? (
                          <Badge ink={false} size="sm" variant="outline">
                            {knowledgeClassLabels[item.knowledgeClass]}
                          </Badge>
                        ) : null}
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
