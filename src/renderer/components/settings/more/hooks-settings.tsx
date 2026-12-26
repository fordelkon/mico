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
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  Toggle
} from '@mico/ui'
import { useWorkspaceCatalog } from '@renderer/stores'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { HookRule } from '@shared/ipc/schemas/agent-settings'
import { ChevronRightIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'

import { PolicyPage } from '../agents/policy-page'
import { settingsEntityListClass } from '../settings-controls'
import { SettingsAlert, SettingsSectionCard } from '../settings-shell'
import { HookRuleDialog } from './hook-rule-dialog'
import { HookTester } from './hook-tester'

const MAX_HOOK_RULES = 100
const HOOKS_VISIBLE_CAP = 10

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

function HooksSettings(): React.JSX.Element {
  const { projects, error: projectsError } = useWorkspaceCatalog()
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

            {value.hooks.length > 0 ? (
              <HookTester
                disabled={saving}
                onEdit={(rule) => setEditing({ rule, isExisting: true })}
                projects={projects}
                rules={value.hooks}
              />
            ) : null}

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
                {error ? <SettingsAlert>{error}</SettingsAlert> : null}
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
