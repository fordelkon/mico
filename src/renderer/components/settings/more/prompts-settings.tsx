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
  Field,
  FieldError,
  FieldLabel,
  IconTooltipButton,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  RadioSelect,
  Textarea,
  TooltipProvider
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  MAX_PROMPTS,
  type PromptTemplate,
  RESERVED_PROMPT_NAMES
} from '@shared/ipc/schemas/workspace-settings'
import { ChevronRight, Plus, Search, Trash2, X } from 'lucide-react'
import * as React from 'react'

import {
  SettingsAlert,
  SettingsHelpTip,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { useWorkspaceSettings } from '../workspaces/use-workspace-settings'

const ALL_SCOPES = '__all__'
const MAX_NAME_LENGTH = 40
const MAX_DESCRIPTION_LENGTH = 160
const MAX_CONTENT_LENGTH = 8_192
const PROMPTS_VISIBLE_CAP = 10
const PROMPT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/

const VARIABLE_SUGGESTIONS = ['selection', 'file', 'workspace', 'branch', 'diff', 'input'] as const
const EMPTY_PROMPTS: readonly PromptTemplate[] = []

interface StarterPrompt {
  name: string
  description: string
  content: string
}

const STARTER_PROMPTS: readonly StarterPrompt[] = [
  {
    name: 'review',
    description: 'Review changes for bugs, edge cases, and maintainability.',
    content:
      'Review the following changes carefully for correctness, edge cases, and clarity. Cite affected files and line numbers.\n\n{{diff}}'
  },
  {
    name: 'commit',
    description: 'Draft a concise Conventional Commit message from the diff.',
    content:
      'Write a concise Conventional Commit message for the changes on {{branch}}.\n\n{{diff}}'
  },
  {
    name: 'explain',
    description: 'Explain how a file or code selection works step by step.',
    content: 'Explain how {{file}} works in clear, plain language, focusing on:\n\n{{selection}}'
  }
]

type EditorDraft = {
  editingId?: string
  name: string
  description: string
  content: string
  projectId: string | null
}

function validatePromptName(
  rawName: string,
  projectId: string | null,
  existingPrompts: readonly PromptTemplate[],
  editingId?: string
): string | undefined {
  const trimmed = rawName.trim()
  if (!trimmed) return undefined
  if (RESERVED_PROMPT_NAMES.has(trimmed)) {
    return `The name "${trimmed}" is reserved for a built-in command.`
  }
  if (!PROMPT_NAME_PATTERN.test(trimmed)) {
    return 'Start with a lowercase letter. Use only lowercase letters, numbers, hyphens, or underscores.'
  }
  const duplicate = existingPrompts.some(
    (prompt) => prompt.id !== editingId && prompt.projectId === projectId && prompt.name === trimmed
  )
  if (duplicate) {
    return projectId
      ? 'A prompt with this name already exists in this workspace.'
      : 'A global prompt with this name already exists.'
  }
  return undefined
}

interface PromptEditorDialogProps {
  draft: EditorDraft
  existingPrompts: readonly PromptTemplate[]
  projects: WorkspaceProject[]
  saving: boolean
  error?: string
  onCancel: () => void
  onSave: (prompt: PromptTemplate) => Promise<void>
}

function PromptEditorDialog({
  draft,
  existingPrompts,
  projects,
  saving,
  error,
  onCancel,
  onSave
}: PromptEditorDialogProps): React.JSX.Element {
  const [name, setName] = React.useState(draft.name)
  const [description, setDescription] = React.useState(draft.description)
  const [content, setContent] = React.useState(draft.content)
  const [projectId, setProjectId] = React.useState<string | null>(draft.projectId)
  const [submitted, setSubmitted] = React.useState(false)

  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)
  const selectionRef = React.useRef<{ start: number; end: number } | null>(null)

  const trimmedName = name.trim()
  const trimmedContent = content.trim()
  const nameValidation = validatePromptName(name, projectId, existingPrompts, draft.editingId)
  const nameError = submitted && !trimmedName ? 'Enter a slash command name.' : nameValidation
  const overLimit = content.length > MAX_CONTENT_LENGTH
  const showCharCount = overLimit || content.length >= Math.floor(MAX_CONTENT_LENGTH * 0.8)
  const contentError = overLimit
    ? `Shorten the content to ${MAX_CONTENT_LENGTH.toLocaleString()} characters or fewer.`
    : submitted && !trimmedContent
      ? 'Enter prompt content.'
      : undefined

  const scopeOptions = React.useMemo(() => {
    const base = projectOptions(projects).map((option) => ({
      value: option.value,
      label: <span className="block max-w-52 truncate">{option.label}</span>
    }))
    if (projectId && !projects.some((project) => project.id === projectId)) {
      base.push({ value: projectId, label: <span>Archived workspace</span> })
    }
    return base
  }, [projects, projectId])

  const recordSelection = (element: HTMLTextAreaElement): void => {
    selectionRef.current = {
      start: element.selectionStart ?? element.value.length,
      end: element.selectionEnd ?? element.value.length
    }
  }

  const insertVariable = (variable: string): void => {
    const token = `{{${variable}}}`
    const textarea = textareaRef.current
    const saved = selectionRef.current

    let nextContent: string
    let nextCaret: number

    if (saved) {
      nextContent = `${content.slice(0, saved.start)}${token}${content.slice(saved.end)}`
      nextCaret = saved.start + token.length
    } else {
      const separator = content.length > 0 && !/\s$/.test(content) ? ' ' : ''
      nextContent = `${content}${separator}${token}`
      nextCaret = nextContent.length
    }

    if (nextContent.length > MAX_CONTENT_LENGTH) return

    setContent(nextContent)
    selectionRef.current = { start: nextCaret, end: nextCaret }
    requestAnimationFrame(() => {
      if (!textarea) return
      textarea.focus()
      textarea.setSelectionRange(nextCaret, nextCaret)
    })
  }

  const canSubmit =
    !saving && Boolean(trimmedName) && Boolean(trimmedContent) && !nameValidation && !overLimit

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setSubmitted(true)
    if (!canSubmit) return
    void onSave({
      id: draft.editingId ?? crypto.randomUUID(),
      name: trimmedName,
      description: description.trim(),
      content: trimmedContent,
      projectId
    })
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onCancel()
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {draft.editingId ? 'Edit prompt' : 'New prompt'}
          </DialogTitle>
          <DialogDescription>
            Type{' '}
            <span className="font-mono text-xs text-text-secondary">/{trimmedName || 'name'}</span>{' '}
            in the composer to insert this template.
          </DialogDescription>
        </DialogHeader>

        <form className="flex min-h-0 flex-1 flex-col" onSubmit={handleSubmit}>
          <DialogBody className="-mx-(--dialog-p) flex min-w-0 flex-col gap-4 px-(--dialog-p) py-1">
            <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
              <Field invalid={Boolean(nameError)}>
                <div className="flex items-center gap-1.5">
                  <FieldLabel htmlFor="prompt-name">Name</FieldLabel>
                  <SettingsHelpTip
                    content="Lowercase letters, numbers, hyphens, or underscores."
                    label="About prompt name"
                  />
                </div>
                <InputGroup
                  aria-invalid={Boolean(nameError)}
                  className="border-border-subtle bg-surface-primary shadow-none"
                  ink={false}
                >
                  <InputGroupAddon>
                    <InputGroupText className="font-mono text-xs text-text-tertiary">
                      /
                    </InputGroupText>
                  </InputGroupAddon>
                  <InputGroupInput
                    aria-describedby={nameError ? 'prompt-name-error' : undefined}
                    aria-invalid={Boolean(nameError)}
                    autoComplete="off"
                    className="font-mono text-xs"
                    disabled={saving}
                    id="prompt-name"
                    maxLength={MAX_NAME_LENGTH}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="review"
                    spellCheck={false}
                    value={name}
                  />
                </InputGroup>
                {nameError ? (
                  <FieldError id="prompt-name-error" ink={false}>
                    {nameError}
                  </FieldError>
                ) : null}
              </Field>

              <Field disabled={saving}>
                <div className="flex items-center gap-1.5">
                  <FieldLabel>Scope</FieldLabel>
                  <SettingsHelpTip
                    content="A workspace prompt overrides a global prompt with the same name."
                    label="About prompt scope"
                  />
                </div>
                <RadioSelect
                  aria-label="Prompt scope"
                  className="w-full max-w-full justify-between [&_span]:truncate"
                  disabled={saving}
                  ink={false}
                  onValueChange={(next) => setProjectId(next || null)}
                  options={scopeOptions}
                  value={projectId ?? ''}
                />
              </Field>
            </div>

            <Field>
              <FieldLabel htmlFor="prompt-description">
                Description <span className="font-normal text-text-tertiary">(optional)</span>
              </FieldLabel>
              <Input
                disabled={saving}
                id="prompt-description"
                ink={false}
                maxLength={MAX_DESCRIPTION_LENGTH}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Short summary shown in the slash menu"
                value={description}
              />
            </Field>

            <Field invalid={Boolean(contentError)}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <FieldLabel htmlFor="prompt-content">Content</FieldLabel>
                  <SettingsHelpTip
                    content="Add {{variable}} placeholders — Mico opens a dialog to fill them in when you insert this template."
                    label="About prompt content"
                  />
                </div>
                {showCharCount ? (
                  <span
                    className={
                      overLimit
                        ? 'text-xs text-danger tabular-nums'
                        : 'text-xs text-text-tertiary tabular-nums'
                    }
                  >
                    {content.length.toLocaleString()} / {MAX_CONTENT_LENGTH.toLocaleString()}
                  </span>
                ) : null}
              </div>
              <Textarea
                aria-describedby={contentError ? 'prompt-content-error' : undefined}
                aria-invalid={Boolean(contentError)}
                className="min-h-36 text-[13px] leading-relaxed"
                disabled={saving}
                id="prompt-content"
                ink={false}
                maxLength={MAX_CONTENT_LENGTH}
                onChange={(event) => {
                  setContent(event.target.value)
                  recordSelection(event.target)
                }}
                onClick={(event) => recordSelection(event.currentTarget)}
                onFocus={(event) => recordSelection(event.currentTarget)}
                onKeyUp={(event) => recordSelection(event.currentTarget)}
                onSelect={(event) => recordSelection(event.currentTarget)}
                placeholder="Write the prompt template. Insert {{variable}} placeholders where needed…"
                ref={textareaRef}
                value={content}
              />

              <div className="space-y-1.5 pt-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-0.5 text-xs text-text-tertiary">Insert:</span>
                  {VARIABLE_SUGGESTIONS.map((variable) => (
                    <button
                      className="inline-flex cursor-pointer items-center rounded-md bg-surface-well px-2 py-0.5 font-mono text-[11px] text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
                      disabled={saving}
                      key={variable}
                      onClick={() => insertVariable(variable)}
                      onMouseDown={(event) => event.preventDefault()}
                      type="button"
                    >
                      {`{{${variable}}}`}
                    </button>
                  ))}
                </div>
                <p className="text-[12px] leading-[1.45] text-text-tertiary">
                  Placeholders like <code className="font-mono text-[11px]">{'{{variable}}'}</code>{' '}
                  prompt for values in a dialog when inserted from the composer.
                </p>

                {contentError ? (
                  <FieldError id="prompt-content-error" ink={false}>
                    {contentError}
                  </FieldError>
                ) : null}
              </div>
            </Field>
          </DialogBody>

          {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}

          <DialogFooter className="mt-4">
            <Button
              disabled={saving}
              ink={false}
              onClick={onCancel}
              size="sm"
              type="button"
              variant="ghost"
            >
              Cancel
            </Button>
            <Button disabled={!canSubmit} ink={true} size="sm" type="submit">
              {draft.editingId ? 'Save prompt' : 'Create prompt'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function PromptsSettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const { value, saving, error, patch, reload } = usePreferences('workspace')
  const { projects, error: workspacesError } = useWorkspaceSettings()

  const [query, setQuery] = React.useState('')
  const [scopeFilter, setScopeFilter] = React.useState<string>(initialProjectId ?? ALL_SCOPES)
  const [showAllPrompts, setShowAllPrompts] = React.useState(false)
  const [editorDraft, setEditorDraft] = React.useState<EditorDraft | null>(null)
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
          open
          onOpenChange={(open) => {
            if (!open && !saving) setDeleteTarget(null)
          }}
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
