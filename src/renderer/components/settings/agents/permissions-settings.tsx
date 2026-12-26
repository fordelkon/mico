import { Button, Toggle } from '@mico/ui'
import type {
  AgentSettings,
  AutoClassifySettings,
  toolGroups
} from '@shared/ipc/schemas/agent-settings'
import { ArrowRightIcon, RotateCcwIcon } from 'lucide-react'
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
import { SettingsSectionCard } from '../settings-shell'
import { useSystemSettings } from '../use-system-settings'
import { DEFAULT_AGENTS } from './agents-defaults'
import { ExecutionSandboxSection } from './permissions-sandbox-section'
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

const DEFAULT_PERMISSIONS = DEFAULT_AGENTS.permissions
const DEFAULT_SANDBOX = DEFAULT_AGENTS.sandbox
const DEFAULT_BASH_TIMEOUT = DEFAULT_AGENTS.bashTimeoutSeconds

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

function PermissionsSettings(): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const about = useSystemSettings('about')
  const detectedSandbox = about.data?.kind === 'about' ? about.data.bashSandbox : undefined
  const [pathError, setPathError] = React.useState<string>()

  const autoAllowId = React.useId()
  const credentialsId = React.useId()
  const dangerousId = React.useId()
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

        const changePermissions = (delta: Partial<typeof permissions>): void => {
          void patch((current) => ({
            permissions: { ...current.permissions, ...delta }
          }))
        }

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
              contentClassName={settingsRowListClass}
              description="The approval model receives user instructions, recent tool decisions, workspace paths and a summary of the proposed tool input. Each review may incur charges."
              padded={false}
              title="Model approvals"
            >
              <SettingsRow
                help="Eligible requests can be approved or denied without asking you. Model errors, timeouts and denial limits return decisions to you. Scheduled runs never use this setting."
                htmlFor={classifierId}
                title="Let a model decide tool requests"
              >
                <Toggle
                  aria-label="Let a model decide tool requests"
                  checked={classifier.enabled}
                  disabled={saving}
                  id={classifierId}
                  ink={false}
                  onCheckedChange={(enabled) => void changeClassifier({ enabled })}
                />
              </SettingsRow>
              <BackgroundModel
                disabled={saving}
                help="If this model is unavailable, Mico asks you for approval."
                key={classifier.model}
                onChange={(model) => void changeClassifier({ model: model ?? undefined })}
                title="Approval model"
                value={classifier.model ?? null}
              />
              {classifier.enabled
                ? CLASSIFIER_LIMITS.map((limit) => (
                    <SettingsRow
                      htmlFor={classifierId + limit.key}
                      key={limit.key}
                      title={limit.title}
                    >
                      <SettingsNumberInput
                        aria-label={limit.title}
                        disabled={saving}
                        id={classifierId + limit.key}
                        max={limit.max}
                        min={limit.min}
                        onCommit={(next) =>
                          next === null ? undefined : changeClassifier({ [limit.key]: next })
                        }
                        step={limit.step}
                        unit={'unit' in limit ? limit.unit : undefined}
                        value={classifier[limit.key]}
                      />
                    </SettingsRow>
                  ))
                : null}
            </SettingsSectionCard>

            <ExecutionSandboxSection
              bashTimeoutSeconds={bashTimeoutSeconds}
              defaultBashTimeout={DEFAULT_BASH_TIMEOUT}
              detectedSandbox={detectedSandbox}
              onPathErrorChange={setPathError}
              patch={patch}
              pathError={pathError}
              sandbox={sandbox}
              saving={saving}
            />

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
