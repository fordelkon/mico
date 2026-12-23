import {
  Badge,
  Button,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Toggle
} from '@mico/ui'
import {
  type AgentSettings,
  AgentSettingsSchema,
  type BashSandboxModeSetting,
  type toolGroups
} from '@shared/ipc/schemas/agent-settings'
import type { BashSandboxStatus } from '@shared/ipc/schemas/system-settings'
import {
  ArrowRightIcon,
  BrainIcon,
  FilePenIcon,
  FileSearchIcon,
  KeyRoundIcon,
  LockKeyholeIcon,
  PlugIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'
import { useSettingsNavigation } from '../settings-main'
import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAdvancedDisclosure, SettingsDetails, SettingsSectionCard } from '../settings-shell'
import { useSystemSettings } from '../use-system-settings'
import { PolicyPage } from './policy-page'

type ToolGroupKey = keyof typeof toolGroups
type PermissionChoice = AgentSettings['permissions'][ToolGroupKey]

interface ToolGroupSpec {
  key: ToolGroupKey
  label: string
  hint: string
  icon: React.ReactNode
  required?: boolean
}

const TOOL_GROUPS: readonly ToolGroupSpec[] = [
  {
    key: 'read',
    label: 'Read and search',
    hint: 'Read, Glob, and Grep, including delegated reads.',
    icon: <FileSearchIcon />
  },
  {
    key: 'change',
    label: 'Edit and write',
    hint: 'Ask overrides the chat’s Accept edits mode.',
    icon: <FilePenIcon />
  },
  {
    key: 'shell',
    label: 'Shell commands',
    hint: 'Bash can access files independently of other tool settings.',
    icon: <TerminalIcon />,
    required: true
  },
  {
    key: 'mcp',
    label: 'MCP calls',
    hint: 'Send arguments to an external MCP server.',
    icon: <PlugIcon />,
    required: true
  },
  {
    key: 'memory',
    label: 'Memory changes',
    hint: 'Save, change, or forget a memory.',
    icon: <BrainIcon />,
    required: true
  }
]

const STANDARD_OPTIONS: readonly SegmentedOption<PermissionChoice>[] = [
  { value: 'default', label: 'Follow chat' },
  { value: 'ask', label: 'Ask' },
  { value: 'block', label: 'Block' }
]

const REQUIRED_OPTIONS: readonly SegmentedOption<'default' | 'block'>[] = [
  { value: 'default', label: 'Always ask' },
  { value: 'block', label: 'Block' }
]

const SANDBOX_MODE_OPTIONS: readonly SegmentedOption<BashSandboxModeSetting>[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'seatbelt', label: 'Seatbelt' },
  { value: 'bwrap', label: 'bwrap' },
  { value: 'none', label: 'Off' }
]

const BUILTIN_PROTECTED_PATHS = [
  'providers.db',
  'secrets.json',
  'sessions.db',
  'memory/',
  'tasks.json'
] as const

const DEFAULTS = AgentSettingsSchema.parse({})
const DEFAULT_PERMISSIONS = DEFAULTS.permissions
const DEFAULT_SANDBOX = DEFAULTS.sandbox
const DEFAULT_BASH_TIMEOUT = DEFAULTS.bashTimeoutSeconds

function isAtDefaults(value: AgentSettings): boolean {
  const { permissions, sandbox, bashTimeoutSeconds } = value
  return (
    permissions.read === DEFAULT_PERMISSIONS.read &&
    permissions.change === DEFAULT_PERMISSIONS.change &&
    permissions.shell === DEFAULT_PERMISSIONS.shell &&
    permissions.mcp === DEFAULT_PERMISSIONS.mcp &&
    permissions.memory === DEFAULT_PERMISSIONS.memory &&
    permissions.autoAllowSafeCommands === DEFAULT_PERMISSIONS.autoAllowSafeCommands &&
    permissions.protectSensitiveReads === DEFAULT_PERMISSIONS.protectSensitiveReads &&
    permissions.blockDangerousCommands === DEFAULT_PERMISSIONS.blockDangerousCommands &&
    sandbox.mode === DEFAULT_SANDBOX.mode &&
    sandbox.failClosed === DEFAULT_SANDBOX.failClosed &&
    sandbox.denyNetwork === DEFAULT_SANDBOX.denyNetwork &&
    sandbox.deniedReadPaths.length === 0 &&
    bashTimeoutSeconds === DEFAULT_BASH_TIMEOUT
  )
}

interface SandboxBadgeMeta {
  label: string
  variant: 'success' | 'warning' | 'secondary'
}

function sandboxBadge(
  status: BashSandboxStatus | undefined,
  mode: BashSandboxModeSetting
): SandboxBadgeMeta {
  if (mode === 'none') {
    return { label: 'Sandbox off', variant: 'secondary' }
  }
  if (status === 'seatbelt') {
    return { label: 'Seatbelt active', variant: 'success' }
  }
  if (status === 'bwrap') {
    return { label: 'bwrap active', variant: 'success' }
  }
  if (status === 'none') {
    return { label: 'Runner unavailable', variant: 'warning' }
  }
  return { label: 'Checking…', variant: 'secondary' }
}

function parseTimeoutSeconds(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < 5 || num > 600) return null
  return num
}

function PermissionsSettings(): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const about = useSystemSettings('about')
  const detectedSandbox = about.data?.kind === 'about' ? about.data.bashSandbox : undefined
  const [newPath, setNewPath] = React.useState('')
  const [pathError, setPathError] = React.useState<string>()
  const [timeoutDraft, setTimeoutDraft] = React.useState<string | null>(null)
  const pathInputId = React.useId()
  const timeoutInputId = React.useId()

  return (
    <PolicyPage
      description="Control tool access, safety guards, and OS command sandboxing for new turns. Blocked tools stay blocked even if the chat allows edits."
      icon={<ShieldCheckIcon />}
      title="Permissions"
    >
      {(value, _update, saving, _error, patch) => {
        const { permissions, sandbox, bashTimeoutSeconds } = value
        const atDefaults = isAtDefaults(value)

        const changePermissions = (delta: Partial<typeof permissions>): void => {
          void patch((current) => ({
            permissions: { ...current.permissions, ...delta }
          }))
        }

        const changeSandbox = (delta: Partial<typeof sandbox>): void => {
          void patch((current) => ({
            sandbox: { ...current.sandbox, ...delta }
          }))
        }

        const addDeniedPath = (): void => {
          const trimmed = newPath.trim()
          if (!trimmed) return
          if (/[\0\r\n]/.test(trimmed) || trimmed.length > 512) {
            setPathError('Enter a valid file or directory path without control characters.')
            return
          }
          if (sandbox.deniedReadPaths.includes(trimmed)) {
            setPathError('This path is already listed.')
            return
          }
          if (sandbox.deniedReadPaths.length >= 64) {
            setPathError('Up to 64 custom denied paths are supported.')
            return
          }
          setPathError(undefined)
          setNewPath('')
          changeSandbox({ deniedReadPaths: [...sandbox.deniedReadPaths, trimmed] })
        }

        const removeDeniedPath = (target: string): void => {
          changeSandbox({
            deniedReadPaths: sandbox.deniedReadPaths.filter((item) => item !== target)
          })
        }

        const rawTimeout = timeoutDraft ?? String(bashTimeoutSeconds)
        const parsedTimeout = parseTimeoutSeconds(rawTimeout)
        const timeoutInvalid = parsedTimeout === null

        const commitTimeout = (): void => {
          if (timeoutDraft === null) return
          if (parsedTimeout !== null && parsedTimeout !== bashTimeoutSeconds) {
            void patch({ bashTimeoutSeconds: parsedTimeout })
          }
          setTimeoutDraft(null)
        }

        const sandboxAdvancedCount =
          (sandbox.deniedReadPaths.length > 0 ? 1 : 0) +
          (bashTimeoutSeconds !== DEFAULT_BASH_TIMEOUT ? 1 : 0)

        const badge = sandboxBadge(detectedSandbox, sandbox.mode)

        return (
          <>
            <SettingsSectionCard
              contentClassName={settingsRowListClass}
              description="Choose whether each tool group follows the chat mode, requires approval, or is blocked."
              icon={<SlidersHorizontalIcon />}
              padded={false}
              title="Tool access"
            >
              {TOOL_GROUPS.map(({ key, label, hint, icon, required }) => (
                <SettingsRow help={hint} icon={icon} key={key} title={label}>
                  {required ? (
                    <SettingsSegmentedControl
                      aria-label={label}
                      onValueChange={(choice) => changePermissions({ [key]: choice })}
                      options={REQUIRED_OPTIONS}
                      value={permissions[key] === 'block' ? 'block' : 'default'}
                    />
                  ) : (
                    <SettingsSegmentedControl
                      aria-label={label}
                      onValueChange={(choice) => changePermissions({ [key]: choice })}
                      options={STANDARD_OPTIONS}
                      value={permissions[key]}
                    />
                  )}
                </SettingsRow>
              ))}
            </SettingsSectionCard>

            <SettingsSectionCard
              action={
                navigate ? (
                  <Button
                    ink={false}
                    onClick={() => navigate('hooks')}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    Manage hooks
                    <ArrowRightIcon className="size-3" />
                  </Button>
                ) : undefined
              }
              contentClassName={settingsRowListClass}
              description="Safety checks applied before tool execution regardless of chat approval mode."
              icon={<LockKeyholeIcon />}
              padded={false}
              title="Safety guards"
            >
              <SettingsRow
                help={
                  <div className="space-y-1.5">
                    <p>
                      Skip the approval prompt for classified read-only inspections and workspace
                      test or lint runs when Bash is allowed.
                    </p>
                    <SettingsDetails title="What commands qualify?">
                      <p className="text-xs leading-relaxed text-text-tertiary">
                        Only commands classified as <code className="font-mono">read_only</code>{' '}
                        (such as git status, diff, log, ls, rg) or{' '}
                        <code className="font-mono">workspace_verify</code> (test, typecheck, lint)
                        without shell redirections, chaining writes, or dangerous flags are
                        auto-allowed. Hook rules and Block policies always take precedence.
                      </p>
                    </SettingsDetails>
                  </div>
                }
                icon={<TerminalIcon />}
                title="Auto-allow safe read & test commands"
              >
                <Toggle
                  aria-label="Auto-allow safe read and test commands"
                  checked={permissions.autoAllowSafeCommands}
                  disabled={permissions.shell === 'block'}
                  ink={false}
                  onCheckedChange={(autoAllowSafeCommands) =>
                    changePermissions({ autoAllowSafeCommands })
                  }
                />
              </SettingsRow>
              <SettingsRow
                help="Require approval when the Read tool targets a recognized credential file, such as .env or .npmrc."
                icon={<KeyRoundIcon />}
                title="Ask before reading credentials"
              >
                <Toggle
                  aria-label="Ask before reading credentials"
                  checked={permissions.protectSensitiveReads}
                  ink={false}
                  onCheckedChange={(protectSensitiveReads) =>
                    changePermissions({ protectSensitiveReads })
                  }
                />
              </SettingsRow>
              <SettingsRow
                help="Reject Bash commands classified as dangerous before asking for approval."
                icon={<ShieldAlertIcon />}
                title="Block dangerous commands"
              >
                <Toggle
                  aria-label="Block dangerous commands"
                  checked={permissions.blockDangerousCommands}
                  ink={false}
                  onCheckedChange={(blockDangerousCommands) =>
                    changePermissions({ blockDangerousCommands })
                  }
                />
              </SettingsRow>
            </SettingsSectionCard>

            <SettingsSectionCard
              contentClassName={settingsRowListClass}
              description="Isolate shell commands with the operating system sandbox (macOS Seatbelt or Linux Bubblewrap)."
              icon={<ShieldIcon />}
              padded={false}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>Execution sandbox</span>
                  <Badge ink={false} size="sm" variant={badge.variant}>
                    {badge.label}
                  </Badge>
                </span>
              }
            >
              <SettingsRow
                help="Auto selects Seatbelt on macOS or bwrap on Linux when available."
                title="OS command sandbox"
              >
                <SettingsSegmentedControl
                  aria-label="OS command sandbox"
                  onValueChange={(mode) => changeSandbox({ mode })}
                  options={SANDBOX_MODE_OPTIONS}
                  value={sandbox.mode}
                />
              </SettingsRow>
              <SettingsRow
                help="Refuse to execute shell commands if the requested sandbox backend cannot be initialized."
                title="Fail closed if sandbox unavailable"
              >
                <Toggle
                  aria-label="Fail closed if sandbox unavailable"
                  checked={sandbox.failClosed}
                  disabled={sandbox.mode === 'none'}
                  ink={false}
                  onCheckedChange={(failClosed) => changeSandbox({ failClosed })}
                />
              </SettingsRow>
              <SettingsRow
                help="Deny outbound network access inside sandboxed Bash invocations."
                title="Block network in sandbox"
              >
                <Toggle
                  aria-label="Block network in sandbox"
                  checked={sandbox.denyNetwork}
                  disabled={sandbox.mode === 'none'}
                  ink={false}
                  onCheckedChange={(denyNetwork) => changeSandbox({ denyNetwork })}
                />
              </SettingsRow>

              <SettingsAdvancedDisclosure
                customizedCount={sandboxAdvancedCount}
                onReset={() => {
                  setTimeoutDraft(null)
                  setPathError(undefined)
                  void patch((current) => ({
                    sandbox: { ...current.sandbox, deniedReadPaths: [] },
                    bashTimeoutSeconds: DEFAULT_BASH_TIMEOUT
                  }))
                }}
                resetDisabled={saving}
                resetLabel="Reset sandbox advanced"
                summary={`${DEFAULT_BASH_TIMEOUT}s shell timeout`}
                title="Advanced"
              >
                <div className="space-y-2.5 px-4 py-3.5">
                  <div>
                    <label
                      className="text-[13.5px] font-medium text-text-primary"
                      htmlFor={pathInputId}
                    >
                      Denied read paths
                    </label>
                    <p className="mt-0.5 text-xs leading-relaxed text-text-tertiary">
                      Mico automatically blocks shell reads of its own private databases and vault.
                      Add extra paths to deny inside the sandbox.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {BUILTIN_PROTECTED_PATHS.map((protectedPath) => (
                      <Badge
                        className="border-border-hairline bg-surface-well font-mono text-[11px] text-text-tertiary"
                        ink={false}
                        key={protectedPath}
                        size="sm"
                        variant="outline"
                      >
                        <LockKeyholeIcon aria-hidden="true" className="size-2.5" />
                        {protectedPath}
                      </Badge>
                    ))}
                    {sandbox.deniedReadPaths.map((customPath) => (
                      <Badge
                        className="gap-1 border-border-default bg-surface-primary font-mono text-[11px] text-text-primary"
                        ink={false}
                        key={customPath}
                        size="sm"
                        variant="outline"
                      >
                        <span className="max-w-64 truncate">{customPath}</span>
                        <button
                          aria-label={`Remove denied path ${customPath}`}
                          className="ml-0.5 inline-flex cursor-pointer items-center rounded text-text-tertiary hover:text-danger focus-visible:outline-2 focus-visible:outline-ring"
                          onClick={() => removeDeniedPath(customPath)}
                          type="button"
                        >
                          <XIcon aria-hidden="true" className="size-3" />
                        </button>
                      </Badge>
                    ))}
                  </div>
                  <div className="flex items-center gap-2 pt-0.5">
                    <Input
                      aria-invalid={Boolean(pathError) || undefined}
                      className="h-8 flex-1 font-mono text-xs"
                      disabled={sandbox.mode === 'none'}
                      id={pathInputId}
                      ink={false}
                      maxLength={512}
                      onChange={(event) => {
                        setPathError(undefined)
                        setNewPath(event.target.value)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          addDeniedPath()
                        }
                      }}
                      placeholder="~/.ssh or /path/to/secrets"
                      value={newPath}
                    />
                    <Button
                      disabled={sandbox.mode === 'none' || !newPath.trim()}
                      ink={false}
                      onClick={addDeniedPath}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <PlusIcon aria-hidden="true" />
                      Add path
                    </Button>
                  </div>
                  {pathError ? (
                    <p className="text-xs text-danger" role="alert">
                      {pathError}
                    </p>
                  ) : null}
                </div>

                <SettingsRow
                  help="Default per-command shell timeout when a command does not specify its own (5–600 sec)."
                  htmlFor={timeoutInputId}
                  title="Default shell timeout"
                >
                  <InputGroup
                    aria-invalid={timeoutInvalid || undefined}
                    className="w-32"
                    ink={false}
                  >
                    <InputGroupInput
                      aria-invalid={timeoutInvalid || undefined}
                      aria-label="Default shell timeout (seconds)"
                      className="text-right font-mono text-xs tabular-nums"
                      id={timeoutInputId}
                      inputMode="numeric"
                      max={600}
                      min={5}
                      onBlur={commitTimeout}
                      onChange={(event) => setTimeoutDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitTimeout()
                        }
                        if (event.key === 'Escape') {
                          setTimeoutDraft(null)
                        }
                      }}
                      step={1}
                      type="number"
                      value={rawTimeout}
                    />
                    <InputGroupAddon
                      align="inline-end"
                      className="font-mono text-[11px] font-normal text-text-tertiary"
                    >
                      sec
                    </InputGroupAddon>
                  </InputGroup>
                </SettingsRow>
              </SettingsAdvancedDisclosure>
            </SettingsSectionCard>

            <div className="flex flex-wrap items-center justify-between gap-3 px-0.5">
              <p className="max-w-md text-xs leading-relaxed text-text-tertiary">
                Resetting permissions restores tool access, safety guards, and sandbox defaults
                while keeping your hooks and harness settings.
              </p>
              <Button
                disabled={atDefaults}
                ink={false}
                onClick={() => {
                  setTimeoutDraft(null)
                  setPathError(undefined)
                  void patch({
                    permissions: DEFAULT_PERMISSIONS,
                    sandbox: DEFAULT_SANDBOX,
                    bashTimeoutSeconds: DEFAULT_BASH_TIMEOUT
                  })
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                <RotateCcwIcon />
                Reset permissions
              </Button>
            </div>
          </>
        )
      }}
    </PolicyPage>
  )
}

export { PermissionsSettings }
