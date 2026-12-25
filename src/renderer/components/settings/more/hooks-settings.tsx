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
  Field,
  FieldError,
  FieldLabel,
  IconTooltipButton,
  Input,
  RadioSelect,
  Toggle
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { type HookRule, HookRuleSchema, matchesHook } from '@shared/ipc/schemas/agent-settings'
import { ChevronRightIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'
import { PolicyPage } from '../agents/policy-page'
import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsEntityListClass
} from '../settings-controls'
import { SettingsAlert, SettingsHelpTip, SettingsSectionCard } from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { useWorkspaceSettings } from '../workspaces/use-workspace-settings'

const MAX_HOOK_RULES = 100
const HOOKS_VISIBLE_CAP = 10
const TOOL_PRESETS = ['*', 'Bash', 'Edit', 'Write', 'Read', 'Grep', 'Glob', 'CallMcpTool'] as const
const TEST_TOOL_PRESETS = ['Bash', 'Edit', 'Write', 'Read', 'Grep', 'Glob', 'CallMcpTool'] as const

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

function createEmptyRule(): HookRule {
  return {
    id: crypto.randomUUID(),
    name: '',
    enabled: true,
    tool: 'Bash',
    projectId: null,
    field: 'command',
    contains: '',
    action: 'ask',
    reason: ''
  }
}

function scopedWorkspaceName(
  projectId: string | null,
  projects: readonly WorkspaceProject[]
): string | null {
  if (projectId === null) return null
  const match = projects.find((project) => project.id === projectId)
  return match ? match.name : 'Archived workspace'
}

function conditionSummary(rule: HookRule): string {
  if (rule.field === 'always') return `${rule.tool} (any input)`
  const fieldLabel = rule.field === 'file_path' ? 'file path' : 'command'
  return `${rule.tool}, ${fieldLabel} contains "${rule.contains}"`
}

function HookRuleRow({
  rule,
  projects,
  disabled,
  onToggle,
  onEdit,
  onDelete
}: {
  rule: HookRule
  projects: readonly WorkspaceProject[]
  disabled?: boolean
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
}): React.JSX.Element {
  const scope = scopedWorkspaceName(rule.projectId, projects)

  return (
    <div
      className="group/hook-row flex cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none"
      onClick={(event) => {
        if (disabled) return
        if (event.target instanceof Element && event.target.closest('button, [role="switch"]')) {
          return
        }
        onEdit()
      }}
    >
      <button
        aria-label={`Edit ${rule.name}`}
        className={
          rule.enabled
            ? 'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-60'
            : 'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none'
        }
        disabled={disabled}
        onClick={onEdit}
        type="button"
      >
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] leading-snug font-medium text-text-primary wrap-anywhere">
              {rule.name}
            </span>
            <Badge
              ink={false}
              size="sm"
              variant={rule.action === 'block' ? 'destructive' : 'warning'}
            >
              {rule.action === 'block' ? 'Block' : 'Ask'}
            </Badge>
            {scope ? (
              <span className="max-w-40 truncate text-xs text-text-tertiary">{scope}</span>
            ) : null}
          </span>
          <span className="block font-mono text-xs leading-relaxed text-text-secondary wrap-anywhere">
            {conditionSummary(rule)}
          </span>
          {rule.reason ? (
            <span className="block text-xs leading-relaxed text-text-tertiary wrap-anywhere">
              {rule.reason}
            </span>
          ) : null}
        </span>
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-text-tertiary transition-colors duration-150 ease-ll-out group-hover/hook-row:text-text-secondary motion-reduce:transition-none"
        />
      </button>

      <div className="flex shrink-0 items-center gap-1.5">
        <Toggle
          aria-label={`Enable ${rule.name}`}
          checked={rule.enabled}
          disabled={disabled}
          ink={false}
          onCheckedChange={onToggle}
        />
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-danger-surface hover:text-danger"
          disabled={disabled}
          icon={<Trash2Icon />}
          ink={false}
          label={`Delete ${rule.name}`}
          onClick={onDelete}
          size="icon-sm"
          tooltip="Delete rule"
        />
      </div>
    </div>
  )
}

function HookRuleDialog({
  draft,
  isExisting,
  projects,
  saving,
  error,
  onSave,
  onClose
}: {
  draft: HookRule
  isExisting: boolean
  projects: WorkspaceProject[]
  saving: boolean
  error?: string
  onSave: (rule: HookRule) => Promise<boolean>
  onClose: () => void
}): React.JSX.Element {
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

function HookTester({
  rules,
  projects
}: {
  rules: readonly HookRule[]
  projects: WorkspaceProject[]
}): React.JSX.Element {
  const [tool, setTool] = React.useState('Bash')
  const [projectId, setProjectId] = React.useState('')
  const [command, setCommand] = React.useState('')
  const [filePath, setFilePath] = React.useState('')

  const toolInputId = React.useId()
  const commandInputId = React.useId()
  const filePathInputId = React.useId()

  const options = projectOptions(projects)
  const resolvedProjectId =
    projectId && projects.some((project) => project.id === projectId) ? projectId : ''

  const trimmedTool = tool.trim()
  const sampleInput: Record<string, string> = {}
  if (command) sampleInput.command = command
  if (filePath) {
    if (trimmedTool === 'Grep' || trimmedTool === 'Glob') {
      sampleInput.path = filePath
    } else {
      sampleInput.file_path = filePath
    }
  }

  const matchedRules = trimmedTool
    ? rules.filter(
        (rule) =>
          rule.enabled && matchesHook(rule, trimmedTool, sampleInput, resolvedProjectId || null)
      )
    : []

  const blockingRules = matchedRules.filter((rule) => rule.action === 'block')
  const askingRules = matchedRules.filter((rule) => rule.action === 'ask')

  const verdict: 'idle' | 'blocked' | 'ask' | 'allowed' = !trimmedTool
    ? 'idle'
    : blockingRules.length > 0
      ? 'blocked'
      : askingRules.length > 0
        ? 'ask'
        : 'allowed'

  return (
    <SettingsSectionCard
      contentClassName="space-y-4"
      description="Check locally which enabled rules match a sample tool call without running anything."
      title="Test a tool call"
    >
      <div className="grid gap-3.5 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={toolInputId}>Tool name</FieldLabel>
          <Input
            className="font-mono text-xs"
            id={toolInputId}
            ink={false}
            onChange={(event) => setTool(event.target.value)}
            placeholder="Bash"
            value={tool}
          />
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {TEST_TOOL_PRESETS.map((preset) => (
              <Button
                className="font-mono text-[11px]"
                ink={false}
                key={preset}
                onClick={() => setTool(preset)}
                size="xs"
                type="button"
                variant={trimmedTool === preset ? 'secondary' : 'outline'}
              >
                {preset}
              </Button>
            ))}
          </div>
        </Field>

        <Field>
          <FieldLabel>Workspace</FieldLabel>
          <RadioSelect
            aria-label="Test workspace scope"
            className="w-full max-w-full justify-between [&_span]:truncate"
            ink={false}
            onValueChange={setProjectId}
            options={options}
            value={resolvedProjectId}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor={commandInputId}>Command (optional)</FieldLabel>
          <Input
            className="font-mono text-xs"
            id={commandInputId}
            ink={false}
            onChange={(event) => setCommand(event.target.value)}
            placeholder="rm -rf dist/"
            value={command}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor={filePathInputId}>File path (optional)</FieldLabel>
          <Input
            className="font-mono text-xs"
            id={filePathInputId}
            ink={false}
            onChange={(event) => setFilePath(event.target.value)}
            placeholder=".env.local"
            value={filePath}
          />
        </Field>
      </div>

      <div aria-live="polite" className="border-t border-border-hairline pt-3.5" role="status">
        {verdict === 'idle' ? (
          <p className="text-xs text-text-tertiary">
            Enter a tool name above to test matching rules.
          </p>
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {verdict === 'blocked' ? (
                <Badge ink={false} size="sm" variant="destructive">
                  Blocked
                </Badge>
              ) : verdict === 'ask' ? (
                <Badge ink={false} size="sm" variant="warning">
                  Requires approval
                </Badge>
              ) : null}
              <span className="text-xs text-text-secondary">
                {matchedRules.length === 0
                  ? 'No enabled hook rules match. Standard permission settings still apply.'
                  : `${matchedRules.length} ${matchedRules.length === 1 ? 'rule' : 'rules'} matched.`}
              </span>
            </div>

            {matchedRules.length > 0 ? (
              <ul className="space-y-1.5 border-t border-border-hairline pt-2.5">
                {matchedRules.map((rule) => (
                  <li className="flex flex-wrap items-center gap-2 text-xs" key={rule.id}>
                    <Badge
                      ink={false}
                      size="sm"
                      variant={rule.action === 'block' ? 'destructive' : 'warning'}
                    >
                      {rule.action === 'block' ? 'Block' : 'Ask'}
                    </Badge>
                    <span className="font-medium text-text-primary">{rule.name}</span>
                    {rule.reason ? (
                      <span className="text-text-tertiary">— {rule.reason}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </div>
    </SettingsSectionCard>
  )
}

function HooksSettings(): React.JSX.Element {
  const { projects, error: projectsError } = useWorkspaceSettings()
  const [editing, setEditing] = React.useState<{ rule: HookRule; isExisting: boolean } | null>(null)
  const [deleting, setDeleting] = React.useState<HookRule | null>(null)
  const [showAllHooks, setShowAllHooks] = React.useState(false)

  return (
    <PolicyPage
      description="Define pre-tool rules to ask for approval or block specific calls."
      title="Hooks"
    >
      {(value, _update, saving, error, patch) => {
        const openNewRule = (): void => {
          setEditing({ rule: createEmptyRule(), isExisting: false })
        }

        const saveRule = async (nextRule: HookRule): Promise<boolean> =>
          patch((current) => {
            const exists = current.hooks.some((item) => item.id === nextRule.id)
            const nextHooks = exists
              ? current.hooks.map((item) => (item.id === nextRule.id ? nextRule : item))
              : [...current.hooks, nextRule]
            return { hooks: nextHooks }
          })

        const toggleRule = (ruleId: string, enabled: boolean): void => {
          void patch((current) => ({
            hooks: current.hooks.map((item) => (item.id === ruleId ? { ...item, enabled } : item))
          }))
        }

        const confirmDelete = async (): Promise<void> => {
          if (!deleting) return
          const targetId = deleting.id
          if (
            await patch((current) => ({
              hooks: current.hooks.filter((item) => item.id !== targetId)
            }))
          ) {
            setDeleting(null)
          }
        }

        const visibleHooks = showAllHooks ? value.hooks : value.hooks.slice(0, HOOKS_VISIBLE_CAP)
        const hiddenHooksCount = value.hooks.length - visibleHooks.length

        return (
          <>
            {projectsError ? (
              <SettingsAlert role="note" variant="warning">
                {projectsError}
              </SettingsAlert>
            ) : null}

            <SettingsSectionCard
              action={
                value.hooks.length > 0 ? (
                  <Button
                    disabled={saving || value.hooks.length >= MAX_HOOK_RULES}
                    ink={true}
                    onClick={openNewRule}
                    size="sm"
                    type="button"
                  >
                    <PlusIcon />
                    Add rule
                  </Button>
                ) : undefined
              }
              anchorId="settings-hooks-rules"
              contentClassName={value.hooks.length > 0 ? settingsEntityListClass : undefined}
              description="Enabled rules run before matching tool calls across new turns."
              padded={false}
              title="Pre-tool rules"
            >
              {value.hooks.length === 0 ? (
                <Empty className="border-0 px-6 py-10" ink={false}>
                  <EmptyHeader>
                    <EmptyTitle>No hook rules configured</EmptyTitle>
                    <EmptyDescription>
                      Create rules to ask for approval or block specific files and shell commands.
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button
                      disabled={saving}
                      ink={true}
                      onClick={openNewRule}
                      size="sm"
                      type="button"
                    >
                      <PlusIcon />
                      Add rule
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : (
                <>
                  {visibleHooks.map((rule) => (
                    <HookRuleRow
                      disabled={saving}
                      key={rule.id}
                      onDelete={() => setDeleting(rule)}
                      onEdit={() => setEditing({ rule, isExisting: true })}
                      onToggle={(enabled) => toggleRule(rule.id, enabled)}
                      projects={projects}
                      rule={rule}
                    />
                  ))}
                  {value.hooks.length > HOOKS_VISIBLE_CAP ? (
                    <div className="flex justify-center px-4 py-2">
                      <Button
                        ink={false}
                        onClick={() => setShowAllHooks((prev) => !prev)}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        {showAllHooks ? 'Show less' : `Show more (${hiddenHooksCount})`}
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </SettingsSectionCard>

            {value.hooks.length > 0 ? <HookTester projects={projects} rules={value.hooks} /> : null}

            {editing ? (
              <HookRuleDialog
                draft={editing.rule}
                error={error}
                isExisting={editing.isExisting}
                key={editing.rule.id}
                onClose={() => setEditing(null)}
                onSave={saveRule}
                projects={projects}
                saving={saving}
              />
            ) : null}

            <AlertDialog
              onOpenChange={(open) => {
                if (!open && !saving) setDeleting(null)
              }}
              open={Boolean(deleting)}
            >
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete hook rule?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Remove “{deleting?.name}”? Future tool calls will no longer be evaluated against
                    this rule.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={saving} ink={false} size="sm">
                    Cancel
                  </AlertDialogCancel>
                  <AlertDialogAction
                    disabled={saving}
                    ink={false}
                    onClick={(event) => {
                      event.preventDefault()
                      void confirmDelete()
                    }}
                    size="sm"
                    variant="destructive"
                  >
                    Delete rule
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        )
      }}
    </PolicyPage>
  )
}

export { HooksSettings }
