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
  IconTooltipButton,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect,
  TooltipProvider
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { useWorkspaceCatalog } from '@renderer/stores'
import { MAX_PROMPTS, type PromptTemplate } from '@shared/ipc/schemas/workspace-settings'
import { ChevronRight, Plus, Search, Trash2, X } from 'lucide-react'
import * as React from 'react'

import {
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import {
  ALL_SCOPES,
  EMPTY_PROMPTS,
  type PromptEditorDraft,
  PROMPTS_VISIBLE_CAP,
  STARTER_PROMPTS,
  type StarterPrompt
} from './prompt-constants'
import { PromptEditorDialog } from './prompt-editor-dialog'

function PromptsSettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const { value, saving, error, patch, reload } = usePreferences('workspace')
  const { projects, error: workspacesError } = useWorkspaceCatalog()

  const [query, setQuery] = React.useState('')
  const [scopeFilter, setScopeFilter] = React.useState<string>(initialProjectId ?? ALL_SCOPES)
  const [showAllPrompts, setShowAllPrompts] = React.useState(false)
  const [editorDraft, setEditorDraft] = React.useState<PromptEditorDraft | null>(null)
  const [deleteTarget, setDeleteTarget] = React.useState<PromptTemplate | null>(null)

  const projectNames = React.useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects]
  )

  const effectiveScopeFilter =
    scopeFilter === ALL_SCOPES || scopeFilter === '' || projectNames.has(scopeFilter)
      ? scopeFilter
      : ALL_SCOPES

  const prompts = value?.prompts ?? EMPTY_PROMPTS
  const atLimit = prompts.length >= MAX_PROMPTS

  const filterOptions = React.useMemo(
    () => [
      { value: ALL_SCOPES, label: 'All scopes' },
      { value: '', label: 'Global' },
      ...projectOptions(projects)
        .slice(1)
        .map((option) => ({
          value: option.value,
          label: <span className="block max-w-44 truncate">{option.label}</span>
        }))
    ],
    [projects]
  )

  const filteredPrompts = React.useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase()
    const visible = prompts.filter((prompt) => {
      if (effectiveScopeFilter === '' && prompt.projectId !== null) return false
      if (
        effectiveScopeFilter !== ALL_SCOPES &&
        effectiveScopeFilter !== '' &&
        prompt.projectId !== effectiveScopeFilter
      ) {
        return false
      }
      if (!normalizedQuery) return true
      const scopeLabel = prompt.projectId
        ? (projectNames.get(prompt.projectId) ?? 'Archived workspace')
        : 'Global'
      return [prompt.name, `/${prompt.name}`, prompt.description, prompt.content, scopeLabel].some(
        (field) => field.toLocaleLowerCase().includes(normalizedQuery)
      )
    })

    return [...visible].sort((left, right) => {
      const rank = (projectId: string | null): number => {
        if (projectId === null) return 0
        if (initialProjectId && projectId === initialProjectId) return 1
        return 2
      }
      const rankDiff = rank(left.projectId) - rank(right.projectId)
      if (rankDiff !== 0) return rankDiff
      return left.name.localeCompare(right.name)
    })
  }, [effectiveScopeFilter, initialProjectId, projectNames, prompts, query])

  const visiblePrompts = showAllPrompts
    ? filteredPrompts
    : filteredPrompts.slice(0, PROMPTS_VISIBLE_CAP)
  const hiddenPromptsCount = filteredPrompts.length - visiblePrompts.length

  const defaultNewProjectId = (): string | null => {
    if (effectiveScopeFilter !== ALL_SCOPES && effectiveScopeFilter !== '') {
      return effectiveScopeFilter
    }
    return null
  }

  const openNewPrompt = (starter?: StarterPrompt): void => {
    setEditorDraft({
      name: starter?.name ?? '',
      description: starter?.description ?? '',
      content: starter?.content ?? '',
      projectId: defaultNewProjectId()
    })
  }

  const openEditPrompt = (prompt: PromptTemplate): void => {
    setEditorDraft({
      editingId: prompt.id,
      name: prompt.name,
      description: prompt.description,
      content: prompt.content,
      projectId: prompt.projectId
    })
  }

  const handleSavePrompt = async (nextPrompt: PromptTemplate): Promise<void> => {
    if (!value) return
    if (
      await patch((current) => {
        const exists = current.prompts.some((item) => item.id === nextPrompt.id)
        const nextPrompts = exists
          ? current.prompts.map((item) => (item.id === nextPrompt.id ? nextPrompt : item))
          : [...current.prompts, nextPrompt]
        return { prompts: nextPrompts }
      })
    ) {
      setEditorDraft(null)
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!value || !deleteTarget) return
    const targetId = deleteTarget.id
    if (
      await patch((current) => ({
        prompts: current.prompts.filter((item) => item.id !== targetId)
      }))
    ) {
      setDeleteTarget(null)
    }
  }

  return (
    <>
      <SettingsPageShell
        actions={
          !value || prompts.length > 0 ? (
            <Button
              disabled={!value || saving || atLimit}
              ink={true}
              onClick={() => openNewPrompt()}
              size="sm"
              type="button"
            >
              <Plus aria-hidden="true" />
              New prompt
            </Button>
          ) : undefined
        }
        description="Create reusable slash templates with {{variable}} placeholders that prompt in a dialog when inserted."
        title="Prompts"
      >
        {workspacesError ? (
          <SettingsAlert variant="warning">{workspacesError}</SettingsAlert>
        ) : null}
        {error && !editorDraft && !deleteTarget ? (
          <SettingsAlert
            action={
              !value ? (
                <Button ink={false} onClick={reload} size="sm" type="button" variant="outline">
                  Retry
                </Button>
              ) : undefined
            }
          >
            {error}
          </SettingsAlert>
        ) : null}

        <SettingsSectionCard
          anchorId="settings-prompts-catalog"
          aria-label="Prompt catalog"
          contentClassName="overflow-hidden rounded-xl"
          padded={false}
        >
          {prompts.length > 0 ? (
            <section
              aria-label="Prompt catalog controls"
              className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border-hairline bg-surface-well px-4 py-3"
            >
              <InputGroup
                className="min-w-0 flex-1 basis-52 border-border-subtle bg-surface-primary shadow-none"
                ink={false}
              >
                <InputGroupAddon>
                  <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label="Search prompts"
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search prompts…"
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
              <RadioSelect
                aria-label="Filter prompts by scope"
                ink={false}
                onValueChange={setScopeFilter}
                options={filterOptions}
                value={effectiveScopeFilter}
              />
            </section>
          ) : null}

          {!value && !error ? (
            <SettingsRowsSkeleton label="Loading prompts" />
          ) : !value ? null : prompts.length === 0 ? (
            <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
              <EmptyHeader>
                <EmptyTitle>No prompts yet</EmptyTitle>
                <EmptyDescription>
                  Save reusable slash templates with &#123;&#123;variable&#125;&#125; placeholders
                  for the chat composer.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="gap-4">
                <Button
                  disabled={saving}
                  ink={true}
                  onClick={() => openNewPrompt()}
                  size="sm"
                  type="button"
                >
                  <Plus aria-hidden="true" />
                  New prompt
                </Button>
                <div className="space-y-2 pt-1">
                  <p className="text-xs text-text-tertiary">Or start from a template</p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {STARTER_PROMPTS.map((starter) => (
                      <button
                        className="inline-flex cursor-pointer items-center rounded-lg bg-surface-well px-2.5 py-1.5 font-mono text-xs font-medium text-text-primary transition-colors duration-150 ease-ll-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
                        disabled={saving}
                        key={starter.name}
                        onClick={() => openNewPrompt(starter)}
                        type="button"
                      >
                        /{starter.name}
                      </button>
                    ))}
                  </div>
                </div>
              </EmptyContent>
            </Empty>
          ) : filteredPrompts.length === 0 ? (
            <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
              <EmptyHeader>
                <EmptyTitle>No matching prompts</EmptyTitle>
                <EmptyDescription>Try a different search term or scope filter.</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  ink={false}
                  onClick={() => {
                    setQuery('')
                    setScopeFilter(ALL_SCOPES)
                  }}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Reset filters
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <TooltipProvider delayDuration={350}>
              <div className="divide-y divide-border-hairline">
                {visiblePrompts.map((prompt) => {
                  const workspaceLabel = prompt.projectId
                    ? (projectNames.get(prompt.projectId) ?? 'Archived workspace')
                    : null

                  return (
                    <div
                      className="group/prompt-row flex min-w-0 cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none"
                      key={prompt.id}
                      onClick={(event) => {
                        if (event.target instanceof Element && event.target.closest('button')) {
                          return
                        }
                        if (!saving) openEditPrompt(prompt)
                      }}
                    >
                      <button
                        aria-label={`Edit /${prompt.name}`}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        disabled={saving}
                        onClick={() => openEditPrompt(prompt)}
                        type="button"
                      >
                        <span className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-semibold text-text-primary">
                              /{prompt.name}
                            </span>
                            {workspaceLabel ? (
                              <span className="max-w-44 truncate text-xs text-text-tertiary">
                                {workspaceLabel}
                              </span>
                            ) : null}
                          </span>
                          {prompt.description ? (
                            <span className="block text-[13px] leading-snug text-text-secondary">
                              {prompt.description}
                            </span>
                          ) : null}
                          <span className="line-clamp-2 block whitespace-pre-wrap text-xs leading-relaxed text-text-tertiary">
                            {prompt.content}
                          </span>
                        </span>
                        <ChevronRight
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-text-tertiary transition-colors duration-150 ease-ll-out group-hover/prompt-row:text-text-secondary motion-reduce:transition-none"
                        />
                      </button>
                      <div className="flex shrink-0 items-center">
                        <IconTooltipButton
                          className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-ll-out hover:bg-danger-surface hover:text-danger motion-reduce:transition-none"
                          disabled={saving}
                          icon={<Trash2 aria-hidden="true" className="size-3.5" />}
                          ink={false}
                          label={`Delete /${prompt.name}`}
                          onClick={() => setDeleteTarget(prompt)}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        />
                      </div>
                    </div>
                  )
                })}
                {filteredPrompts.length > PROMPTS_VISIBLE_CAP ? (
                  <div className="flex justify-center px-4 py-2">
                    <Button
                      ink={false}
                      onClick={() => setShowAllPrompts((prev) => !prev)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {showAllPrompts ? 'Show less' : `Show more (${hiddenPromptsCount})`}
                    </Button>
                  </div>
                ) : null}
              </div>
            </TooltipProvider>
          )}
        </SettingsSectionCard>
      </SettingsPageShell>

      {editorDraft ? (
        <PromptEditorDialog
          draft={editorDraft}
          error={error}
          existingPrompts={prompts}
          key={editorDraft.editingId ?? `new:${editorDraft.name}`}
          onCancel={() => setEditorDraft(null)}
          onSave={handleSavePrompt}
          projects={projects}
          saving={saving}
        />
      ) : null}

      {deleteTarget ? (
        <AlertDialog
          onOpenChange={(open) => {
            if (!open && !saving) setDeleteTarget(null)
          }}
          open
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete /{deleteTarget.name}?</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">
                This removes the prompt template from the slash command menu. Existing messages are
                not affected.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {error ? <SettingsAlert>{error}</SettingsAlert> : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={saving} ink={false}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={saving}
                ink={false}
                onClick={(event) => {
                  event.preventDefault()
                  void handleConfirmDelete()
                }}
                variant="destructive"
              >
                Delete prompt
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </>
  )
}

export { PromptsSettings }
