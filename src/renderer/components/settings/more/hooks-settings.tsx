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
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  IconTooltipButton,
  Input,
  RadioSelect,
  Toggle
} from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { type HookRule, HookRuleSchema, matchesHook } from '@shared/ipc/schemas/agent-settings'
import {
  BanIcon,
  CheckCircle2Icon,
  FlaskConicalIcon,
  FolderIcon,
  PencilIcon,
  PlusIcon,
  ShieldAlertIcon,
  Trash2Icon,
  WebhookIcon
} from 'lucide-react'
import * as React from 'react'
import { PolicyPage } from '../agents/policy-page'
import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsAlert, SettingsSectionCard } from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { useWorkspaceSettings } from '../workspaces/use-workspace-settings'

const MAX_HOOK_RULES = 100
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

function workspaceLabel(projectId: string | null, projects: readonly WorkspaceProject[]): string {
  if (projectId === null) return 'All workspaces'
  const match = projects.find((project) => project.id === projectId)
  return match ? match.name : 'Archived workspace'
}

function conditionSummary(rule: HookRule): string {
  if (rule.field === 'always') return `Tool: ${rule.tool} · always`
  return `Tool: ${rule.tool} · ${rule.field} contains "${rule.contains}"`
}

function HookRuleRow({
  rule,
  projects,
  onToggle,
  onEdit,
  onDelete
}: {
  rule: HookRule
  projects: readonly WorkspaceProject[]
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
}): React.JSX.Element {
  const scope = workspaceLabel(rule.projectId, projects)

  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-4 py-3.5 transition-[background-color] duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none">
      <div
        className={
          rule.enabled
            ? 'min-w-0 flex-[1_1_16rem] space-y-1.5'
            : 'min-w-0 flex-[1_1_16rem] space-y-1.5 opacity-60'
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13.5px] leading-snug font-medium text-text-primary wrap-anywhere">
            {rule.name}
          </span>
          <Badge
            ink={false}
            size="sm"
            variant={rule.action === 'block' ? 'destructive' : 'warning'}
          >
            {rule.action === 'block' ? (
              <BanIcon aria-hidden="true" />
            ) : (
              <ShieldAlertIcon aria-hidden="true" />
            )}
            {rule.action === 'block' ? 'Block' : 'Ask'}
          </Badge>
          <Badge ink={false} size="sm" variant="outline">
            <FolderIcon aria-hidden="true" />
            <span className="max-w-40 truncate">{scope}</span>
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <code className="inline-flex max-w-full items-center rounded-md border border-border-hairline bg-surface-well px-2 py-0.5 font-mono text-[11px] leading-relaxed text-text-secondary wrap-anywhere">
            {conditionSummary(rule)}
          </code>
        </div>

        {rule.reason ? (
          <p className="text-xs leading-relaxed text-text-tertiary wrap-anywhere">{rule.reason}</p>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
        <Toggle
          aria-label={`Enable ${rule.name}`}
          checked={rule.enabled}
          ink={false}
          onCheckedChange={onToggle}
        />
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          icon={<PencilIcon />}
          ink={false}
          label={`Edit ${rule.name}`}
          onClick={onEdit}
          size="icon-sm"
          tooltip="Edit rule"
        />
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-danger-surface hover:text-danger"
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
            {isExisting ? 'Edit hook rule' : 'New hook rule'}
          </DialogTitle>
          <DialogDescription>
            Evaluate tool calls before execution. Matching rules require approval or block the call
            outright.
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
              <FieldLabel htmlFor={toolId}>Tool</FieldLabel>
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
              <FieldDescription>
                Use <code className="font-mono">*</code> to match every tool, or choose an exact
                tool name.
              </FieldDescription>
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
                <FieldLabel htmlFor={containsId}>Contains text</FieldLabel>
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
                <FieldDescription>
                  {rule.field === 'file_path'
                    ? 'Literal substring match against file_path (Read, Edit, Write) or path (Grep, Glob). Paths are not resolved.'
                    : 'Literal substring match against the tool command input. Shell syntax is not parsed.'}
                </FieldDescription>
                <FieldError ink={false}>{validationErrors.contains}</FieldError>
              </Field>
            ) : null}

            <Field invalid={Boolean(validationErrors.reason)}>
              <FieldLabel htmlFor={reasonId}>Reason shown to model/user</FieldLabel>
              <Input
                aria-invalid={Boolean(validationErrors.reason) || undefined}
                id={reasonId}
                ink={false}
                maxLength={256}
                onChange={(event) => {
                  clearFieldError('reason')
                  setRule({ ...rule, reason: event.target.value })
                }}
                placeholder="Optional explanation shown when this rule triggers"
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
      description="Check locally which enabled rules match a sample tool call. Nothing is executed."
      icon={<FlaskConicalIcon />}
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

      <div
        aria-live="polite"
        className="rounded-xl border border-border-hairline bg-surface-well p-3.5"
        role="status"
      >
        {verdict === 'idle' ? (
          <p className="text-xs text-text-tertiary">
            Enter a tool name above to test matching rules.
          </p>
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {verdict === 'blocked' ? (
                  <Badge ink={false} size="sm" variant="destructive">
                    <BanIcon aria-hidden="true" />
                    Blocked
                  </Badge>
                ) : verdict === 'ask' ? (
                  <Badge ink={false} size="sm" variant="warning">
                    <ShieldAlertIcon aria-hidden="true" />
                    Requires approval
                  </Badge>
                ) : (
                  <Badge ink={false} size="sm" variant="success">
                    <CheckCircle2Icon aria-hidden="true" />
                    Allowed
                  </Badge>
                )}
                <span className="text-xs text-text-secondary">
                  {matchedRules.length === 0
                    ? 'No enabled hook rules match. Standard permission settings still apply.'
                    : `${matchedRules.length} ${matchedRules.length === 1 ? 'rule' : 'rules'} matched.`}
                </span>
              </div>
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

  return (
    <PolicyPage
      description="Intercept tool calls before execution to require approval or block matching actions."
      icon={<WebhookIcon />}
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
                    disabled={value.hooks.length >= MAX_HOOK_RULES}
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
              contentClassName={value.hooks.length > 0 ? settingsRowListClass : undefined}
              description="Enabled rules run before matching tool calls across new turns."
              icon={<WebhookIcon />}
              padded={false}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>Pre-tool rules</span>
                  <Badge className="tabular-nums" ink={false} size="sm" variant="secondary">
                    {value.hooks.length} / {MAX_HOOK_RULES} rules
                  </Badge>
                </span>
              }
            >
              {value.hooks.length === 0 ? (
                <Empty className="border-0 px-6 py-10" ink={false}>
                  <EmptyHeader>
                    <EmptyMedia
                      className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                      ink={false}
                      variant="icon"
                    >
                      <WebhookIcon />
                    </EmptyMedia>
                    <EmptyTitle>No hook rules configured</EmptyTitle>
                    <EmptyDescription>
                      Create pre-tool rules to ask for approval or block specific files and shell
                      commands.
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button ink={true} onClick={openNewRule} size="sm" type="button">
                      <PlusIcon />
                      Add rule
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : (
                value.hooks.map((rule) => (
                  <HookRuleRow
                    key={rule.id}
                    onDelete={() => setDeleting(rule)}
                    onEdit={() => setEditing({ rule, isExisting: true })}
                    onToggle={(enabled) => toggleRule(rule.id, enabled)}
                    projects={projects}
                    rule={rule}
                  />
                ))
              )}
            </SettingsSectionCard>

            <HookTester projects={projects} rules={value.hooks} />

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
