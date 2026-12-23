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
  MAX_MEMORY_RECORDS,
  MAX_RECALLED_TOPICS,
  type MemoryItem,
  type MemoryRequest,
  type MemoryView
} from '@shared/ipc/schemas/memory'
import { Brain, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react'
import * as React from 'react'

import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { MemoryEditor } from './memory-editor'

type EditorState = { kind: 'edit'; item?: MemoryItem } | { kind: 'forget'; item: MemoryItem }
type ScopeFilter = 'all' | MemoryItem['scope']
type CategoryFilter = 'all' | MemoryItem['category']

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

const DEFAULT_MEMORY_ERROR = 'Could not update memory. Refresh and try again.'

const categoryLabels = {
  user: 'Preference',
  feedback: 'Feedback',
  project: 'Project',
  reference: 'Reference'
} as const satisfies Record<MemoryItem['category'], string>

interface VerificationBadgeMeta {
  label: string
  variant: 'success' | 'destructive' | 'outline'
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
} as const satisfies Record<NonNullable<MemoryItem['verificationState']>, VerificationBadgeMeta>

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
      description="Manage local knowledge that Mico can include in future requests."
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
  const [view, setView] = React.useState<MemoryView>()
  const [query, setQuery] = React.useState('')
  const [prompt, setPrompt] = React.useState('')
  const [scope, setScope] = React.useState<ScopeFilter>('all')
  const [category, setCategory] = React.useState<CategoryFilter>('all')
  const [editor, setEditor] = React.useState<EditorState>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string>()

  React.useEffect(() => {
    let active = true
    void window.api.memory.manage({ action: 'list', projectId }).then(
      (result) => {
        if (active) setView(result)
      },
      (reason) => {
        if (active) setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
      }
    )
    return () => {
      active = false
    }
  }, [projectId])

  const update = async (request: MemoryRequest): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const next = await window.api.memory.manage({ ...request, projectId })
      setView(next)
      if (request.action === 'save') {
        setQuery('')
        setCategory('all')
        setScope('all')
      }
      setEditor(undefined)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : DEFAULT_MEMORY_ERROR)
    } finally {
      setBusy(false)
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
      onClick={() => void update({ action: 'list' })}
      size="icon-sm"
      type="button"
      variant="outline"
    />
  )

  if (!view) {
    return error ? (
      <SettingsAlert action={refreshButton}>{error}</SettingsAlert>
    ) : (
      <div className="flex min-h-40 items-center justify-center">
        <Spinner aria-label="Loading memories" />
      </div>
    )
  }

  const { records, settings, preview } = view
  const configure = (patch: Partial<MemoryView['settings']>): void => {
    void update({ action: 'configure', settings: { ...settings, ...patch } })
  }

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const matches = records.filter(
    (item) =>
      (scope === 'all' || item.scope === scope) &&
      (category === 'all' || category === item.category) &&
      (!normalizedQuery ||
        [item.key, item.summary, item.content].some((text) =>
          text.toLocaleLowerCase().includes(normalizedQuery)
        ))
  )

  return (
    <TooltipProvider delayDuration={350}>
      {error && !editor ? <SettingsAlert action={refreshButton}>{error}</SettingsAlert> : null}

      <Tabs className="gap-5" defaultValue="memories" ink={false}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList variant="segmented">
            <TabsTrigger value="memories">Memories</TabsTrigger>
            <TabsTrigger value="preferences">Preferences</TabsTrigger>
          </TabsList>
          <div className="flex items-center gap-2">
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
          </div>

          {(['user', 'project'] as const).map((group) => {
            if ((scope !== 'all' && group !== scope) || (!project && group === 'project')) {
              return null
            }

            const items = matches.filter((item) => item.scope === group)
            const count = records.filter((item) => item.scope === group).length

            return (
              <SettingsSectionCard
                action={
                  <Badge
                    className="border-border-hairline bg-surface-primary font-mono text-[11px] text-text-secondary tabular-nums"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    {count} / {MAX_MEMORY_RECORDS}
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
                        {count
                          ? 'No matching memories'
                          : group === 'user'
                            ? 'No user memories yet'
                            : 'No project memories yet'}
                      </EmptyTitle>
                      <EmptyDescription>
                        {count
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
                    return (
                      <div
                        className="flex min-w-0 items-start justify-between gap-4 px-4 py-3.5 transition-colors duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none"
                        key={item.key}
                      >
                        <div className="min-w-0 flex-1 space-y-1.5 wrap-anywhere">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="text-sm font-semibold text-text-primary">
                              {item.summary}
                            </p>
                            <Badge
                              className="border-border-hairline bg-surface-well text-text-secondary"
                              ink={false}
                              size="sm"
                              variant="outline"
                            >
                              {categoryLabels[item.category]}
                            </Badge>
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
                          </div>
                          <p className="line-clamp-2 whitespace-pre-wrap text-[13px] leading-relaxed text-text-secondary">
                            {item.content}
                          </p>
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
                            icon={<Pencil aria-hidden="true" className="size-3.5" />}
                            ink={false}
                            label={`Edit ${item.summary}`}
                            onClick={() => {
                              setError(undefined)
                              setEditor({ kind: 'edit', item })
                            }}
                            size="icon-sm"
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
        </TabsContent>

        <TabsContent className="flex flex-col gap-6" value="preferences">
          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            description="Applies across all workspaces. Explicit memory tools remain available."
            padded={false}
            title="Automatic recall"
          >
            <SettingsRow
              help="Automatically surface relevant user preferences and notes at the start of a new turn."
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
              help="Include workspace-specific notes and file reminders alongside your global memories."
              title="Include project memories and file reminders"
            >
              <Toggle
                aria-label="Include project memories and file reminders"
                checked={settings.project}
                disabled={busy || !settings.automatic}
                ink={false}
                onCheckedChange={(value) => configure({ project: value })}
              />
            </SettingsRow>
            <SettingsRow
              help="Preferences and feedback are recalled separately."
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
          </SettingsSectionCard>

          <SettingsSectionCard
            contentClassName="space-y-3.5"
            description="See which summaries match a message in this workspace. The preview runs locally."
            title="Preview recall"
          >
            <form
              className="flex flex-wrap items-center gap-2 sm:flex-nowrap"
              onSubmit={(event) => {
                event.preventDefault()
                if (!busy) void update({ action: 'preview', query: prompt })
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
                    if (preview) setView({ ...view, preview: undefined })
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
                        className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 py-2 first:pt-0 last:pb-0"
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
          onSave={(request) => void update(request)}
          workspaceName={project?.name}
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
                  void update({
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
