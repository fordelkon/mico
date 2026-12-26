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
  RadioSelect
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { type HookRule, HookRuleSchema } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'

import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { SettingsAlert, SettingsHelpTip } from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'

const TOOL_PRESETS = ['*', 'Bash', 'Edit', 'Write', 'Read', 'Grep', 'Glob', 'CallMcpTool'] as const

const ACTION_OPTIONS: readonly SegmentedOption<HookRule['action']>[] = [
  { value: 'ask', label: 'Ask for approval' },
  { value: 'block', label: 'Block call' }
]

const FIELD_OPTIONS: readonly SegmentedOption<HookRule['field']>[] = [
  { value: 'always', label: 'Any input' },
  { value: 'file_path', label: 'File path' },
  { value: 'command', label: 'Command' }
]

type ValidationErrors = Partial<Record<'name' | 'tool' | 'contains' | 'reason' | 'form', string>>

interface HookRuleDialogProps {
  draft: HookRule
  isExisting: boolean
  projects: readonly WorkspaceProject[]
  saving: boolean
  error?: string
  onSave: (rule: HookRule) => Promise<boolean>
  onClose: () => void
}

function HookRuleDialog({
  draft,
  isExisting,
  projects,
  saving,
  error,
  onSave,
  onClose
}: HookRuleDialogProps): React.JSX.Element {
  const [rule, setRule] = React.useState<HookRule>(draft)
  const [validationErrors, setValidationErrors] = React.useState<ValidationErrors>({})

  const nameId = React.useId()
  const toolId = React.useId()
  const containsId = React.useId()
  const reasonId = React.useId()

  const baseOptions = projectOptions(projects)
  const hasMatchingProject = Boolean(
    rule.projectId && projects.some((project) => project.id === rule.projectId)
  )
  const options =
    rule.projectId && !hasMatchingProject
      ? [...baseOptions, { value: rule.projectId, label: 'Archived workspace' }]
      : baseOptions
  const scopeValue = rule.projectId ?? ''

  const clearFieldError = (field: keyof ValidationErrors): void => {
    setValidationErrors((prev) => {
      if (!prev[field] && !prev.form) return prev
      return { ...prev, [field]: undefined, form: undefined }
    })
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()

    const candidate: HookRule = {
      ...rule,
      name: rule.name.trim(),
      tool: rule.tool.trim(),
      contains: rule.field === 'always' ? '' : rule.contains,
      reason: rule.reason.trim()
    }

    const parsed = HookRuleSchema.safeParse(candidate)
    if (!parsed.success) {
      const nextErrors: ValidationErrors = {}
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (key === 'name') {
          nextErrors.name ??= 'Enter a rule name (1–80 characters).'
        } else if (key === 'tool') {
          nextErrors.tool ??= 'Enter "*" or a tool name starting with a letter (for example, Bash).'
        } else if (key === 'contains') {
          nextErrors.contains ??= issue.message
        } else if (key === 'reason') {
          nextErrors.reason ??= 'Keep the reason under 256 characters.'
        } else if (rule.field !== 'always' && rule.contains.trim().length === 0) {
          nextErrors.contains ??= issue.message
        } else {
          nextErrors.form ??= issue.message
        }
      }
      setValidationErrors(nextErrors)
      return
    }

    setValidationErrors({})
    if (await onSave(parsed.data)) onClose()
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {isExisting ? 'Edit hook rule' : 'Add hook rule'}
          </DialogTitle>
          <DialogDescription>
            Matching rules ask for approval or block tool calls before they run.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex min-h-0 flex-1 flex-col"
          id="hook-rule-form"
          onSubmit={(e) => void handleSubmit(e)}
        >
          <DialogBody className="-mx-(--dialog-p) flex min-w-0 flex-col gap-4 px-(--dialog-p) py-1">
            <Field invalid={Boolean(validationErrors.name)}>
              <FieldLabel htmlFor={nameId}>Name</FieldLabel>
              <Input
                aria-invalid={Boolean(validationErrors.name) || undefined}
                autoFocus
                id={nameId}
                ink={false}
                maxLength={80}
                onChange={(event) => {
                  clearFieldError('name')
                  setRule({ ...rule, name: event.target.value })
                }}
                placeholder="Guard environment files"
                value={rule.name}
              />
              <FieldError ink={false}>{validationErrors.name}</FieldError>
            </Field>

            <Field>
              <FieldLabel>Action</FieldLabel>
              <SettingsSegmentedControl
                aria-label="Rule action"
                onValueChange={(action) => setRule({ ...rule, action })}
                options={ACTION_OPTIONS}
                value={rule.action}
              />
            </Field>

            <Field invalid={Boolean(validationErrors.tool)}>
              <div className="flex items-center gap-1.5">
                <FieldLabel htmlFor={toolId}>Tool</FieldLabel>
                <SettingsHelpTip
                  content='Use "*" to match every tool, or enter an exact tool name.'
                  label="About tool matching"
                />
              </div>
              <Input
                aria-invalid={Boolean(validationErrors.tool) || undefined}
                className="font-mono text-xs"
                id={toolId}
                ink={false}
                maxLength={128}
                onChange={(event) => {
                  clearFieldError('tool')
                  setRule({ ...rule, tool: event.target.value })
                }}
                placeholder="*"
                value={rule.tool}
              />
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {TOOL_PRESETS.map((preset) => {
                  const active = rule.tool.trim() === preset
                  return (
                    <Button
                      className="font-mono text-[11px]"
                      ink={false}
                      key={preset}
                      onClick={() => {
                        clearFieldError('tool')
                        setRule({ ...rule, tool: preset })
                      }}
                      size="xs"
                      type="button"
                      variant={active ? 'secondary' : 'outline'}
                    >
                      {preset}
                    </Button>
                  )
                })}
              </div>
              <FieldError ink={false}>{validationErrors.tool}</FieldError>
            </Field>

            <Field>
              <FieldLabel>Workspace scope</FieldLabel>
              <RadioSelect
                aria-label="Workspace scope"
                className="w-full max-w-full justify-between [&_span]:truncate"
                ink={false}
                onValueChange={(projectId) => setRule({ ...rule, projectId: projectId || null })}
                options={options}
                value={scopeValue}
              />
            </Field>

            <Field>
              <FieldLabel>Match condition</FieldLabel>
              <SettingsSegmentedControl
                aria-label="Match condition"
                onValueChange={(field) => {
                  clearFieldError('contains')
                  setRule({
                    ...rule,
                    field,
                    contains: field === 'always' ? '' : rule.contains
                  })
                }}
                options={FIELD_OPTIONS}
                value={rule.field}
              />
            </Field>

            {rule.field !== 'always' ? (
              <Field invalid={Boolean(validationErrors.contains)}>
                <div className="flex items-center gap-1.5">
                  <FieldLabel htmlFor={containsId}>Contains text</FieldLabel>
                  <SettingsHelpTip
                    content={
                      rule.field === 'file_path'
                        ? 'Literal substring match against the file or search path.'
                        : 'Literal substring match against the shell command text.'
                    }
                    label="About text matching"
                  />
                </div>
                <Input
                  aria-invalid={Boolean(validationErrors.contains) || undefined}
                  className="font-mono text-xs"
                  id={containsId}
                  ink={false}
                  maxLength={256}
                  onChange={(event) => {
                    clearFieldError('contains')
                    setRule({ ...rule, contains: event.target.value })
                  }}
                  placeholder={rule.field === 'file_path' ? '.env' : 'rm -rf'}
                  value={rule.contains}
                />
                <FieldError ink={false}>{validationErrors.contains}</FieldError>
              </Field>
            ) : null}

            <Field invalid={Boolean(validationErrors.reason)}>
              <FieldLabel htmlFor={reasonId}>Reason</FieldLabel>
              <Input
                aria-invalid={Boolean(validationErrors.reason) || undefined}
                id={reasonId}
                ink={false}
                maxLength={256}
                onChange={(event) => {
                  clearFieldError('reason')
                  setRule({ ...rule, reason: event.target.value })
                }}
                placeholder="Optional note shown when this rule triggers"
                value={rule.reason}
              />
              <FieldError ink={false}>{validationErrors.reason}</FieldError>
            </Field>
          </DialogBody>

          {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}
          {validationErrors.form ? (
            <SettingsAlert className="mt-3 shrink-0">{validationErrors.form}</SettingsAlert>
          ) : null}

          <DialogFooter className="mt-4">
            <Button
              disabled={saving}
              ink={false}
              onClick={onClose}
              size="sm"
              type="button"
              variant="ghost"
            >
              Cancel
            </Button>
            <Button disabled={saving} ink={true} size="sm" type="submit">
              {isExisting ? 'Save rule' : 'Add rule'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { HookRuleDialog }
