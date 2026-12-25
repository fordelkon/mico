import { Badge, Button, Input, Toggle } from '@mico/ui'
import {
  type AgentSettings,
  AgentSettingsSchema,
  type AutoClassifySettings,
  type BashSandboxModeSetting,
  type toolGroups
} from '@shared/ipc/schemas/agent-settings'
import type { BashSandboxStatus } from '@shared/ipc/schemas/system-settings'
import { ArrowRightIcon, PlusIcon, RotateCcwIcon, XIcon } from 'lucide-react'
import * as React from 'react'
import { BackgroundModel } from '../background-model'
import {
  type SegmentedOption,
  SettingsNumberInput,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { useSettingsNavigation } from '../settings-main'
import { SettingsRow } from '../settings-row'
import { SettingsAdvancedDisclosure, SettingsHelpTip, SettingsSectionCard } from '../settings-shell'
import { useSystemSettings } from '../use-system-settings'
import { PolicyPage } from './policy-page'

type ToolGroupKey = keyof typeof toolGroups
type PermissionChoice = AgentSettings['permissions'][ToolGroupKey]

interface ToolGroupSpec {
  key: ToolGroupKey
  label: string
  tooltip: string
  required?: boolean
}

const TOOL_GROUPS: readonly ToolGroupSpec[] = [
  {
    key: 'read',
    label: 'Read and search',
    tooltip: 'Read, Glob, and Grep, including delegated reads.'
  },
  {
    key: 'change',
    label: 'Edit and write',
    tooltip: 'Ask overrides the chat Accept edits mode.'
  },
  {
    key: 'shell',
    label: 'Shell commands',
    tooltip: 'Shell commands can access files independently of other tool settings.',
    required: true
  },
  {
    key: 'mcp',
    label: 'MCP calls',
    tooltip: 'Send arguments to an external MCP server.',
    required: true
  },
  {
    key: 'memory',
    label: 'Memory changes',
    tooltip: 'Save, update, or forget a memory.',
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

const CLASSIFIED_OPTIONS: readonly SegmentedOption<PermissionChoice>[] = [
  { value: 'default', label: 'Automatic' },
  { value: 'ask', label: 'Always ask' },
  { value: 'block', label: 'Block' }
]

const CLASSIFIER_LIMITS = [
  { key: 'timeoutMs', title: 'Decision timeout', min: 3000, max: 60000, step: 1000, unit: 'ms' },
  { key: 'maxConsecutiveDenials', title: 'Consecutive denials', min: 1, max: 20, step: 1 },
  { key: 'maxWindowDenials', title: 'Denials in 50 decisions', min: 1, max: 50, step: 1 }
] as const

const SANDBOX_MODE_OPTIONS: readonly SegmentedOption<'auto' | 'none'>[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'none', label: 'Off' }
]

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
    !permissions.autoClassify.enabled &&
    !permissions.autoClassify.model &&
    CLASSIFIER_LIMITS.every(
      ({ key }) => permissions.autoClassify[key] === DEFAULT_PERMISSIONS.autoClassify[key]
    ) &&
    sandbox.mode === DEFAULT_SANDBOX.mode &&
    sandbox.failClosed === DEFAULT_SANDBOX.failClosed &&
    sandbox.denyNetwork === DEFAULT_SANDBOX.denyNetwork &&
    sandbox.deniedReadPaths.length === 0 &&
    bashTimeoutSeconds === DEFAULT_BASH_TIMEOUT
  )
}

function formatSandboxEngine(status: BashSandboxStatus): string {
  switch (status) {
    case 'seatbelt':
      return 'macOS Seatbelt'
    case 'bwrap':
      return 'Linux bubblewrap'
    case 'none':
      return 'Unavailable'
  }
}

function PermissionsSettings(): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const about = useSystemSettings('about')
  const detectedSandbox = about.data?.kind === 'about' ? about.data.bashSandbox : undefined
  const [newPath, setNewPath] = React.useState('')
  const [pathError, setPathError] = React.useState<string>()

  const autoAllowId = React.useId()
  const credentialsId = React.useId()
  const dangerousId = React.useId()
  const failClosedId = React.useId()
  const denyNetworkId = React.useId()
  const pathInputId = React.useId()
  const timeoutInputId = React.useId()
  const classifierId = React.useId()

  return (
    <PolicyPage
      description="Control tool approval defaults, safety guards, and command sandboxing."
      title="Permissions"
    >
      {(value, _update, saving, _error, patch) => {
        const { permissions, sandbox, bashTimeoutSeconds } = value
        const classifier = permissions.autoClassify
        const changeClassifier = (delta: Partial<AutoClassifySettings>): Promise<boolean> =>
          patch((current) => ({
            permissions: { autoClassify: { ...current.permissions.autoClassify, ...delta } }
          }))
        const atDefaults = isAtDefaults(value)
        const sandboxEnabled = sandbox.mode !== 'none'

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
          if (saving) return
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
            setPathError('Up to 64 custom blocked paths are supported.')
            return
          }
          setPathError(undefined)
          setNewPath('')
          void patch((current) => {
            if (
              current.sandbox.deniedReadPaths.includes(trimmed) ||
              current.sandbox.deniedReadPaths.length >= 64
            ) {
              return { sandbox: current.sandbox }
            }
            return {
              sandbox: {
                ...current.sandbox,
                deniedReadPaths: [...current.sandbox.deniedReadPaths, trimmed]
              }
            }
          })
        }

        const removeDeniedPath = (target: string): void => {
          if (saving) return
          void patch((current) => ({
            sandbox: {
              ...current.sandbox,
              deniedReadPaths: current.sandbox.deniedReadPaths.filter((item) => item !== target)
            }
          }))
        }

        const sandboxAdvancedCount =
          (sandboxEnabled && sandbox.deniedReadPaths.length > 0 ? 1 : 0) +
          (bashTimeoutSeconds !== DEFAULT_BASH_TIMEOUT ? 1 : 0)

        return (
          <>
            <SettingsSectionCard
              anchorId="settings-permissions-tools"
              contentClassName={settingsRowListClass}
              description="Blocked tools stay blocked even if the chat allows edits."
              padded={false}
              title="Tool access"
            >
              {TOOL_GROUPS.map(({ key, label, tooltip, required }) => (
                <SettingsRow help={tooltip} key={key} title={label}>
                  {required && !classifier.enabled ? (
                    <SettingsSegmentedControl
                      aria-label={label}
                      disabled={saving}
                      onValueChange={(choice) => changePermissions({ [key]: choice })}
                      options={REQUIRED_OPTIONS}
                      value={permissions[key] === 'block' ? 'block' : 'default'}
                    />
                  ) : (
                    <SettingsSegmentedControl
                      aria-label={label}
                      disabled={saving}
                      onValueChange={(choice) => changePermissions({ [key]: choice })}
                      options={required ? CLASSIFIED_OPTIONS : STANDARD_OPTIONS}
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
              anchorId="settings-permissions-guards"
              contentClassName={settingsRowListClass}
              description="Applied before tools run regardless of chat approval mode."
              padded={false}
              title="Safety guards"
            >
              {permissions.shell !== 'block' ? (
                <SettingsRow
                  help="Skip approval for read-only inspections and workspace test, lint, or typecheck runs."
                  htmlFor={autoAllowId}
                  title="Auto-allow safe read and test commands"
                  tooltip="Applies to commands like git status, diff, log, ls, and rg without redirections or chained writes. Hooks and Block rules still take precedence."
                >
                  <Toggle
                    aria-label="Auto-allow safe read and test commands"
                    checked={permissions.autoAllowSafeCommands}
                    disabled={saving}
                    id={autoAllowId}
                    ink={false}
                    onCheckedChange={(autoAllowSafeCommands) =>
                      changePermissions({ autoAllowSafeCommands })
                    }
                  />
                </SettingsRow>
              ) : null}
              <SettingsRow
                help="Require approval when reading recognized credential files such as .env or .npmrc."
                htmlFor={credentialsId}
                title="Ask before reading credentials"
              >
                <Toggle
                  aria-label="Ask before reading credentials"
                  checked={permissions.protectSensitiveReads}
                  disabled={saving}
                  id={credentialsId}
                  ink={false}
                  onCheckedChange={(protectSensitiveReads) =>
                    changePermissions({ protectSensitiveReads })
                  }
                />
              </SettingsRow>
              <SettingsRow
                help="Reject shell commands classified as dangerous before asking for approval."
                htmlFor={dangerousId}
                title="Block dangerous commands"
              >
                <Toggle
                  aria-label="Block dangerous commands"
                  checked={permissions.blockDangerousCommands}
                  disabled={saving}
                  id={dangerousId}
                  ink={false}
                  onCheckedChange={(blockDangerousCommands) =>
                    changePermissions({ blockDangerousCommands })
                  }
                />
              </SettingsRow>
            </SettingsSectionCard>

            <SettingsSectionCard
              anchorId="settings-permissions-classifier"
              title="Model approvals"
              description="The approval model receives user instructions, recent tool decisions, workspace paths and a summary of the proposed tool input. Each review may incur charges."
              contentClassName={settingsRowListClass}
              padded={false}
            >
              <SettingsRow
                title="Let a model decide tool requests"
                htmlFor={classifierId}
                help="Eligible requests can be approved or denied without asking you. Model errors, timeouts and denial limits return decisions to you. Scheduled runs never use this setting."
              >
                <Toggle
                  aria-label="Let a model decide tool requests"
                  id={classifierId}
                  ink={false}
                  disabled={saving}
                  checked={classifier.enabled}
                  onCheckedChange={(enabled) => void changeClassifier({ enabled })}
                />
              </SettingsRow>
              <BackgroundModel
                key={classifier.model}
                title="Approval model"
                value={classifier.model ?? null}
                disabled={saving}
                onChange={(model) => void changeClassifier({ model: model ?? undefined })}
                help="If this model is unavailable, Mico asks you for approval."
              />
              {classifier.enabled
                ? CLASSIFIER_LIMITS.map((limit) => (
                    <SettingsRow
                      key={limit.key}
                      title={limit.title}
                      htmlFor={classifierId + limit.key}
                    >
                      <SettingsNumberInput
                        aria-label={limit.title}
                        id={classifierId + limit.key}
                        disabled={saving}
                        min={limit.min}
                        max={limit.max}
                        step={limit.step}
                        unit={'unit' in limit ? limit.unit : undefined}
                        value={classifier[limit.key]}
                        onCommit={(next) =>
                          next === null ? undefined : changeClassifier({ [limit.key]: next })
                        }
                      />
                    </SettingsRow>
                  ))
                : null}
            </SettingsSectionCard>

            <SettingsSectionCard
              anchorId="settings-permissions-sandbox"
              contentClassName={settingsRowListClass}
              padded={false}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>Execution sandbox</span>
                  {detectedSandbox ? (
                    <Badge
                      ink={false}
                      size="sm"
                      variant={detectedSandbox === 'none' ? 'warning' : 'secondary'}
                    >
                      {formatSandboxEngine(detectedSandbox)}
                    </Badge>
                  ) : null}
                </span>
              }
            >
              <SettingsRow
                help="Uses the built-in operating system sandbox to isolate shell commands."
                title="OS command sandbox"
              >
                <SettingsSegmentedControl
                  aria-label="OS command sandbox"
                  disabled={saving}
                  onValueChange={(mode: BashSandboxModeSetting) => changeSandbox({ mode })}
                  options={SANDBOX_MODE_OPTIONS}
                  value={sandboxEnabled ? 'auto' : 'none'}
                />
              </SettingsRow>

              {sandboxEnabled ? (
                <>
                  <SettingsRow
                    help="Refuse to run shell commands if the operating system sandbox cannot start."
                    htmlFor={failClosedId}
                    title="Block shell commands when sandbox is unavailable"
                  >
                    <Toggle
                      aria-label="Block shell commands when sandbox is unavailable"
                      checked={sandbox.failClosed}
                      disabled={saving}
                      id={failClosedId}
                      ink={false}
                      onCheckedChange={(failClosed) => changeSandbox({ failClosed })}
                    />
                  </SettingsRow>
                  <SettingsRow
                    help="Deny outbound network access for sandboxed shell commands."
                    htmlFor={denyNetworkId}
                    title="Block network in sandbox"
                  >
                    <Toggle
                      aria-label="Block network in sandbox"
                      checked={sandbox.denyNetwork}
                      disabled={saving}
                      id={denyNetworkId}
                      ink={false}
                      onCheckedChange={(denyNetwork) => changeSandbox({ denyNetwork })}
                    />
                  </SettingsRow>
                </>
              ) : null}

              <SettingsAdvancedDisclosure
                customizedCount={sandboxAdvancedCount}
                onReset={() => {
                  setPathError(undefined)
                  void patch((current) => ({
                    sandbox: { ...current.sandbox, deniedReadPaths: [] },
                    bashTimeoutSeconds: DEFAULT_BASH_TIMEOUT
                  }))
                }}
                resetDisabled={saving}
                resetLabel="Reset sandbox advanced"
                title="Advanced"
              >
                {sandboxEnabled ? (
                  <div className="space-y-2.5 px-4">
                    <div className="flex items-center gap-1.5">
                      <label
                        className="text-[13px] font-medium text-text-primary"
                        htmlFor={pathInputId}
                      >
                        Blocked read paths
                      </label>
                      <SettingsHelpTip
                        content="Mico app data is always protected. Add extra paths to block inside the sandbox."
                        label="About blocked read paths"
                      />
                    </div>
                    {sandbox.deniedReadPaths.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5">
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
                              aria-label={`Remove blocked path ${customPath}`}
                              className="ml-0.5 inline-flex cursor-pointer items-center rounded text-text-tertiary hover:text-danger focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                              disabled={saving}
                              onClick={() => removeDeniedPath(customPath)}
                              type="button"
                            >
                              <XIcon aria-hidden="true" className="size-3" />
                            </button>
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                    <div className="flex items-center gap-2">
                      <Input
                        aria-invalid={Boolean(pathError) || undefined}
                        className="h-8 flex-1 font-mono text-xs"
                        disabled={saving}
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
                        disabled={saving || !newPath.trim()}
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
                ) : null}

                <SettingsRow
                  help="Default timeout when a command does not set its own (5–600 seconds)."
                  htmlFor={timeoutInputId}
                  title="Default shell timeout"
                >
                  <SettingsNumberInput
                    aria-label="Default shell timeout (seconds)"
                    coarseStep={30}
                    disabled={saving}
                    id={timeoutInputId}
                    max={600}
                    min={5}
                    onCommit={(next) => {
                      if (next !== null) return patch({ bashTimeoutSeconds: next })
                      return undefined
                    }}
                    step={5}
                    unit="sec"
                    value={bashTimeoutSeconds}
                  />
                </SettingsRow>
              </SettingsAdvancedDisclosure>
            </SettingsSectionCard>

            <div className="flex justify-end px-0.5">
              <Button
                disabled={saving || atDefaults}
                ink={false}
                onClick={() => {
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
                Restore defaults
              </Button>
            </div>
          </>
        )
      }}
    </PolicyPage>
  )
}

export { PermissionsSettings }
