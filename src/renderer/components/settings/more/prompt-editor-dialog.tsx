import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
  RadioSelect,
  Textarea
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { PromptTemplate } from '@shared/ipc/schemas/workspace-settings'
import * as React from 'react'

import { SettingsAlert, SettingsHelpTip } from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import {
  MAX_CONTENT_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_NAME_LENGTH,
  type PromptEditorDraft,
  validatePromptName,
  VARIABLE_SUGGESTIONS
} from './prompt-constants'

interface PromptEditorDialogProps {
  draft: PromptEditorDraft
  existingPrompts: readonly PromptTemplate[]
  projects: readonly WorkspaceProject[]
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
  const [insertError, setInsertError] = React.useState('')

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

    const excess = nextContent.length - MAX_CONTENT_LENGTH
    if (excess > 0) {
      setInsertError(
        `Select or remove ${excess} more ${excess === 1 ? 'character' : 'characters'} to make room for ${token}.`
      )
      return
    }

    setInsertError('')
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
      onOpenChange={(open) => {
        if (!open && !saving) onCancel()
      }}
      open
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
                  setInsertError('')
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

                {insertError ? (
                  <p className="text-xs text-danger" role="alert">
                    {insertError}
                  </p>
                ) : null}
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

export { PromptEditorDialog }
