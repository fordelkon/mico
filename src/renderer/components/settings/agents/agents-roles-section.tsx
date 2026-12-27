import {
  BUILTIN_SUBAGENT_PROFILES,
  hasMutatingSubagentTool,
  resolveDesktopWorkerLimits,
  type SubagentProfile
} from '@mico/protocol'
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  IconTooltipButton,
  Input,
  Textarea
} from '@mico/ui'
import { isWindowsPlatform } from '@renderer/api'
import { useSandboxBackend } from '@renderer/hooks/use-sandbox-backend'
import type { AgentSettings, ResearchRole } from '@shared/ipc/schemas/agent-settings'
import { GitBranchIcon, PencilIcon, PlusIcon, ShieldCheckIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'

import { BackgroundModel } from '../background-model'
import { settingsEntityListClass } from '../settings-controls'
import { SettingsAlert, SettingsSectionCard } from '../settings-shell'
import {
  MAX_INSTRUCTIONS_LENGTH,
  MAX_PROFILES,
  PROFILES_VISIBLE_CAP,
  type ResearchSettings
} from './agents-defaults'

function AgentProfileEditorDialog({
  draft,
  research,
  save,
  close,
  saving,
  error
}: {
  draft: ResearchRole
  research: ResearchSettings
  save: (next: Partial<ResearchSettings>) => Promise<boolean>
  close: () => void
  saving: boolean
  error?: string
}): React.JSX.Element {
  const [role, setRole] = React.useState<ResearchRole>(draft)
  const [removing, setRemoving] = React.useState(false)
  const nameId = React.useId()
  const instructionsId = React.useId()

  const exists = research.roles.some((item) => item.id === role.id)
  const trimmedName = role.name.trim()
  const trimmedInstructions = role.instructions.trim()
  const canSave = Boolean(trimmedName && trimmedInstructions)
  const showCharCount = role.instructions.length >= Math.floor(MAX_INSTRUCTIONS_LENGTH * 0.8)
  const remainingChars = MAX_INSTRUCTIONS_LENGTH - role.instructions.length

  const commit = async (): Promise<void> => {
    if (removing) {
      const remaining = research.roles.filter((item) => item.id !== role.id)
      const nextSelected = research.selected === role.id ? null : research.selected
      if (await save({ roles: remaining, selected: nextSelected })) close()
      return
    }

    if (!canSave) return

    const normalized: ResearchRole = {
      id: role.id,
      model: role.model ?? null,
      name: trimmedName,
      instructions: trimmedInstructions
    }

    const nextRoles = exists
      ? research.roles.map((item) => (item.id === normalized.id ? normalized : item))
      : [...research.roles, normalized]

    const nextSelected = exists ? research.selected : normalized.id

    if (await save({ roles: nextRoles, selected: nextSelected })) close()
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !saving) close()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {removing
              ? 'Delete research profile?'
              : exists
                ? 'Edit research profile'
                : 'Add research profile'}
          </DialogTitle>
          <DialogDescription>
            {removing
              ? 'Turns using this profile fall back to Researcher. This cannot be undone.'
              : 'Read-only workers receive these instructions with each assignment.'}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="-mx-(--dialog-p) px-(--dialog-p) py-1">
          {removing ? (
            <SettingsAlert role="note" variant="warning">
              Profile <span className="font-medium text-text-primary">{role.name.trim()}</span> will
              be permanently removed.
            </SettingsAlert>
          ) : (
            <div className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor={nameId}>Name</FieldLabel>
                <Input
                  autoFocus
                  id={nameId}
                  ink={false}
                  maxLength={80}
                  onChange={(event) => setRole({ ...role, name: event.target.value })}
                  placeholder="Code reviewer"
                  value={role.name}
                />
              </Field>

              <BackgroundModel
                disabled={saving}
                help="A separate model receives the assignment, project instructions and read results in isolation. If unavailable, the worker stops."
                key={role.model}
                onChange={(model) => setRole({ ...role, model })}
                title="Research model"
                value={role.model ?? null}
              />

              <Field>
                <div className="flex items-baseline justify-between gap-2">
                  <FieldLabel htmlFor={instructionsId}>Instructions</FieldLabel>
                  {showCharCount ? (
                    <span
                      aria-live="polite"
                      className={
                        remainingChars <= 150
                          ? 'text-xs text-warning tabular-nums'
                          : 'text-xs text-text-tertiary tabular-nums'
                      }
                    >
                      {role.instructions.length.toLocaleString()} /{' '}
                      {MAX_INSTRUCTIONS_LENGTH.toLocaleString()}
                    </span>
                  ) : null}
                </div>
                <Textarea
                  className="min-h-36 text-[13px]"
                  id={instructionsId}
                  ink={false}
                  maxLength={MAX_INSTRUCTIONS_LENGTH}
                  onChange={(event) => setRole({ ...role, instructions: event.target.value })}
                  placeholder="Check for regressions, inspect edge cases, and cite affected files with line numbers."
                  value={role.instructions}
                />
              </Field>
            </div>
          )}
        </DialogBody>

        {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}

        <DialogFooter className="mt-4">
          {exists && !removing ? (
            <Button
              className="mr-auto text-danger hover:bg-danger-surface hover:text-danger"
              disabled={saving}
              ink={false}
              onClick={() => setRemoving(true)}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash2Icon />
              Delete
            </Button>
          ) : null}
          <Button
            disabled={saving}
            ink={false}
            onClick={() => {
              if (removing) {
                setRemoving(false)
              } else {
                close()
              }
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {removing ? 'Back' : 'Cancel'}
          </Button>
          <Button
            disabled={saving || (!removing && !canSave)}
            ink={!removing}
            onClick={() => void commit()}
            size="sm"
            type="button"
            variant={removing ? 'destructive' : 'default'}
          >
            {removing ? 'Delete profile' : exists ? 'Save profile' : 'Create profile'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ProfileRow({
  name,
  description,
  active,
  disabled,
  onSelect,
  onEdit
}: {
  name: string
  description: string
  active: boolean
  disabled?: boolean
  onSelect: () => void
  onEdit?: () => void
}): React.JSX.Element {
  return (
    <div
      className={
        active
          ? 'flex cursor-pointer items-start justify-between gap-3 bg-brand-surface/55 px-4 py-3 transition-[background-color] duration-150 ease-ll-out motion-reduce:transition-none'
          : 'flex cursor-pointer items-start justify-between gap-3 px-4 py-3 transition-[background-color] duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none'
      }
      onClick={(event) => {
        if (disabled) return
        if (event.target instanceof Element && event.target.closest('button')) return
        if (!active) onSelect()
      }}
    >
      <button
        aria-pressed={active}
        className="group/profile-row flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-md text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-60"
        disabled={disabled}
        onClick={() => {
          if (!active) onSelect()
        }}
        type="button"
      >
        <span
          aria-hidden="true"
          className={
            active
              ? 'mt-1 flex size-4 shrink-0 items-center justify-center rounded-full border-2 border-brand'
              : 'mt-1 flex size-4 shrink-0 items-center justify-center rounded-full border border-border-default transition-colors duration-150 ease-ll-out group-hover/profile-row:border-text-tertiary motion-reduce:transition-none'
          }
        >
          {active ? <span className="size-2 rounded-full bg-brand" /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] leading-snug font-medium text-text-primary wrap-anywhere">
            {name}
          </span>
          <span className="mt-0.5 line-clamp-2 text-[12.5px] leading-relaxed text-text-secondary wrap-anywhere">
            {description}
          </span>
        </span>
      </button>

      {onEdit ? (
        <div className="flex shrink-0 items-center pt-0.5">
          <IconTooltipButton
            className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={disabled}
            icon={<PencilIcon />}
            ink={false}
            label={`Edit ${name}`}
            onClick={onEdit}
            size="icon-sm"
            tooltip="Edit profile"
          />
        </div>
      ) : null}
    </div>
  )
}

function BuiltInRoleRow({
  profile,
  research,
  coderLabel
}: {
  profile: SubagentProfile
  research: ResearchSettings
  coderLabel: string
}): React.JSX.Element {
  const isWritable = hasMutatingSubagentTool(profile.allowedTools)
  const { maxSteps, timeoutMs } = resolveDesktopWorkerLimits(profile, research)
  const stepLimit = profile.id === 'coder' ? research.limitCoderSteps : research.limitReaderSteps
  const tokenBudget = profile.maxInputTokens.toLocaleString('en-US')
  const limits = [
    stepLimit && `${maxSteps} steps`,
    stepLimit && `${profile.maxToolCalls} tool calls`,
    research.limitWorkerTime && `${timeoutMs / 1000}s`,
    `${tokenBudget} input tokens`
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="flex items-start justify-between gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[13px] leading-snug font-medium text-text-primary">
            {profile.name}
          </span>
          <Badge
            ink={false}
            size="sm"
            variant={isWritable && coderLabel !== 'Isolated worktree' ? 'warning' : 'secondary'}
          >
            {isWritable ? (
              <>
                <GitBranchIcon aria-hidden="true" className="size-3" />
                {coderLabel}
              </>
            ) : (
              <>
                <ShieldCheckIcon aria-hidden="true" className="size-3" />
                Read-only
              </>
            )}
          </Badge>
          <span className="ml-auto text-xs text-text-secondary tabular-nums">{limits}</span>
        </div>
        <p className="text-[12.5px] leading-relaxed text-text-secondary">{profile.description}</p>
        {isWritable ? (
          <p className="text-xs leading-relaxed text-text-secondary">
            Coder needs exclusive access to the files it edits.
          </p>
        ) : null}
      </div>
    </div>
  )
}

function ResearchProfilesSection({
  settings,
  saving,
  showAllProfiles,
  onToggleShowAll,
  onAddProfile,
  onEditProfile,
  onSelectProfile
}: {
  settings: AgentSettings
  saving: boolean
  showAllProfiles: boolean
  onToggleShowAll: () => void
  onAddProfile: () => void
  onEditProfile: (role: ResearchRole) => void
  onSelectProfile: (selected: string | null) => void
}): React.JSX.Element | null {
  const detected = useSandboxBackend()
  const { research, sandbox } = settings
  if (!research.enabled) return null

  const windows = isWindowsPlatform() || detected === 'mxc' || sandbox.mode === 'mxc'
  let coderLabel = 'Isolated worktree'
  if (settings.toolAccess !== 'default' || sandbox.mode === 'none') coderLabel = 'Unavailable'
  else if (!detected) coderLabel = 'Requires sandbox'
  else if (
    detected === 'none' ||
    (sandbox.mode !== 'auto' && sandbox.mode !== detected) ||
    (windows && detected !== 'mxc')
  )
    coderLabel = 'Unavailable'
  else if (settings.defaultSandboxMode === 'read-only') coderLabel = 'Requires write access'
  const roleSummary = windows
    ? 'On Windows, Coder requires Microsoft MXC and a writable workspace. Otherwise, workers are read-only and the main agent can edit with permission.'
    : 'Coder requires an available command sandbox and a writable workspace. Custom profiles have read-only access.'

  const visibleRoles = showAllProfiles
    ? research.roles
    : research.roles.slice(0, PROFILES_VISIBLE_CAP)
  const hiddenCount = research.roles.length - visibleRoles.length

  return (
    <SettingsSectionCard
      action={
        <Button
          disabled={saving || research.roles.length >= MAX_PROFILES}
          ink={false}
          onClick={onAddProfile}
          size="sm"
          type="button"
          variant="outline"
        >
          <PlusIcon />
          Add profile
        </Button>
      }
      anchorId="settings-agents-profiles"
      contentClassName={settingsEntityListClass}
      description={roleSummary}
      padded={false}
      title="Agent roles & profiles"
    >
      <div className="bg-surface-well/35 px-4 py-1.5 text-[11px] font-medium tracking-wide text-text-tertiary uppercase">
        Built-in roles
      </div>
      {BUILTIN_SUBAGENT_PROFILES.map((profile) => (
        <BuiltInRoleRow
          key={profile.id}
          profile={profile}
          research={research}
          coderLabel={coderLabel}
        />
      ))}

      <div className="bg-surface-well/35 px-4 py-1.5 text-[11px] font-medium tracking-wide text-text-tertiary uppercase">
        Custom profiles
      </div>
      <ProfileRow
        active={research.selected === null}
        description="Default read-only workspace investigator using the conversation model."
        disabled={saving}
        name="Researcher"
        onSelect={() => onSelectProfile(null)}
      />
      {visibleRoles.map((role) => (
        <ProfileRow
          active={research.selected === role.id}
          description={role.instructions}
          disabled={saving}
          key={role.id}
          name={role.name}
          onEdit={() => onEditProfile(role)}
          onSelect={() => onSelectProfile(role.id)}
        />
      ))}
      {research.roles.length > PROFILES_VISIBLE_CAP ? (
        <div className="flex justify-center px-4 py-2">
          <Button ink={false} onClick={onToggleShowAll} size="xs" type="button" variant="ghost">
            {showAllProfiles ? 'Show less' : `Show more (${hiddenCount})`}
          </Button>
        </div>
      ) : null}
    </SettingsSectionCard>
  )
}

export { AgentProfileEditorDialog, ResearchProfilesSection }
