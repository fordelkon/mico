import { type ApprovalMode, type SandboxMode, toLegacyPermissionMode } from '@mico/protocol'
import { Badge, Button, Input, Toggle } from '@mico/ui'
import type {
  AgentSettings,
  AutoClassifyRules,
  AutoClassifySettings,
  toolGroups
} from '@shared/ipc/schemas/agent-settings'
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
import { SettingsSectionCard } from '../settings-shell'
import { useSystemSettings } from '../use-system-settings'
import { DEFAULT_AGENTS } from './agents-defaults'
import { PermissionsGrantsSection } from './permissions-grants-section'
import { ExecutionSandboxSection } from './permissions-sandbox-section'
import { PolicyPage } from './policy-page'

type ToolGroupKey = keyof typeof toolGroups
type PermissionChoice = AgentSettings['permissions'][ToolGroupKey]
type RuleBucketKey = keyof AutoClassifyRules

interface ToolGroupSpec {
  key: ToolGroupKey
  label: string
  tooltip: string
  required?: boolean
}

interface RuleBucketSpec {
  key: RuleBucketKey
  label: string
  help: string
  placeholder: string
}

const DEFAULT_SANDBOX_OPTIONS: readonly SegmentedOption<SandboxMode>[] = [
  { value: 'read-only', label: 'Read-only' },
  { value: 'workspace-write', label: 'Workspace' },
  { value: 'full-access', label: 'Full' }
]

const DEFAULT_APPROVAL_OPTIONS: readonly SegmentedOption<Exclude<ApprovalMode, 'dont-ask'>>[] = [
  { value: 'plan', label: 'Plan' },
  { value: 'ask', label: 'Ask' },
  { value: 'accept-edits', label: 'Auto-edit' },
  { value: 'auto', label: 'Auto' }
]

const TOOL_GROUPS: readonly ToolGroupSpec[] = [
  {
    key: 'read',
    label: 'Read and search',
    tooltip: 'Read, Glob, and Grep, including delegated reads.'
  },
  {
    key: 'change',
    label: 'Edit and write',
    tooltip: 'Ask overrides the chat Auto-edit mode.'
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

const AUTO_MODE_RULE_BUCKETS: readonly RuleBucketSpec[] = [
  {
    key: 'environment',
    label: 'Environment context',
    help: 'Trusted workspace facts given to the classifier.',
    placeholder: 'Local development repo with disposable test fixtures'
  },
  {
    key: 'allow',
    label: 'Allow rules',
    help: 'Patterns the classifier may approve automatically.',
    placeholder: 'Allow running pnpm vitest and typecheck scripts'
  },
  {
    key: 'softDeny',
    label: 'Escalate rules (soft deny)',
    help: 'Actions that should pause and ask for your manual review.',
    placeholder: 'Ask before installing packages or changing lockfiles'
  },
  {
    key: 'hardDeny',
    label: 'Block rules (hard deny)',
    help: 'Actions the classifier should deny without asking.',
    placeholder: 'Never push directly to main or drop database tables'
  }
]

const MAX_RULES_PER_BUCKET = 32
const DEFAULT_PERMISSIONS = DEFAULT_AGENTS.permissions
const DEFAULT_SANDBOX = DEFAULT_AGENTS.sandbox
const DEFAULT_BASH_TIMEOUT = DEFAULT_AGENTS.bashTimeoutSeconds

function areRulesEmpty(rules: AutoClassifyRules): boolean {
  return (
    rules.environment.length === 0 &&
    rules.allow.length === 0 &&
    rules.softDeny.length === 0 &&
    rules.hardDeny.length === 0
  )
}

function isAtDefaults(value: AgentSettings): boolean {
  const { defaultSandboxMode, defaultApprovalMode, permissions, sandbox, bashTimeoutSeconds } =
    value
  return (
    defaultSandboxMode === DEFAULT_AGENTS.defaultSandboxMode &&
    defaultApprovalMode === DEFAULT_AGENTS.defaultApprovalMode &&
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
    !permissions.autoClassify.stage1Model &&
    areRulesEmpty(permissions.autoClassify.rules) &&
    CLASSIFIER_LIMITS.every(
      ({ key }) => permissions.autoClassify[key] === DEFAULT_PERMISSIONS.autoClassify[key]
    ) &&
    sandbox.mode === DEFAULT_SANDBOX.mode &&
    sandbox.failClosed === DEFAULT_SANDBOX.failClosed &&
    sandbox.denyNetwork === DEFAULT_SANDBOX.denyNetwork &&
    sandbox.networkPolicy === DEFAULT_SANDBOX.networkPolicy &&
    sandbox.allowedDomains.length === 0 &&
    sandbox.deniedReadPaths.length === 0 &&
    bashTimeoutSeconds === DEFAULT_BASH_TIMEOUT
  )
}

function AutoModeRuleList({
  spec,
  items,
  saving,
  onChange
}: {
  spec: RuleBucketSpec
  items: readonly string[]
  saving: boolean
  onChange: (nextItems: string[]) => void
}): React.JSX.Element {
  const [draft, setDraft] = React.useState('')
  const [error, setError] = React.useState<string>()
  const inputId = React.useId()

  const addItem = (): void => {
    if (saving) return
    const trimmed = draft.trim()
    if (!trimmed) return
    if (trimmed.length > 256) {
      setError('Keep each rule under 256 characters.')
      return
    }
    if (items.includes(trimmed)) {
      setError('This rule is already listed.')
      return
    }
    if (items.length >= MAX_RULES_PER_BUCKET) {
      setError(`Up to ${MAX_RULES_PER_BUCKET} rules are supported per group.`)
      return
    }
    setError(undefined)
    setDraft('')
    onChange([...items, trimmed])
  }

  return (
    <div className="space-y-2 px-4">
      <div className="space-y-0.5">
        <label className="text-[13px] font-medium text-text-primary" htmlFor={inputId}>
          {spec.label}
        </label>
        <p className="text-xs text-text-secondary">{spec.help}</p>
      </div>
      {items.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {items.map((rule) => (
            <Badge
              className="gap-1 border-border-default bg-surface-primary text-[11px] text-text-primary"
              ink={false}
              key={rule}
              size="sm"
              variant="outline"
            >
              <span className="max-w-72 truncate">{rule}</span>
              <button
                aria-label={`Remove ${spec.label} rule: ${rule}`}
                className="ml-0.5 inline-flex cursor-pointer items-center rounded text-text-tertiary hover:text-danger focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                disabled={saving}
                onClick={() => onChange(items.filter((item) => item !== rule))}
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
          aria-invalid={Boolean(error) || undefined}
          className="h-8 flex-1 text-xs"
          disabled={saving}
          id={inputId}
          ink={false}
          maxLength={256}
          onChange={(event) => {
            setError(undefined)
            setDraft(event.target.value)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              addItem()
            }
          }}
          placeholder={spec.placeholder}
          value={draft}
        />
        <Button
          aria-label={`Add ${spec.label}`}
          disabled={saving || !draft.trim()}
          ink={false}
          onClick={addItem}
          size="sm"
          type="button"
          variant="outline"
        >
          <PlusIcon aria-hidden="true" />
          Add
        </Button>
      </div>
      {error ? (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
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
      description="Control tool approval defaults, Auto Mode classifier rules, saved grants, and command sandboxing."
      title="Permissions"
    >
      {(value, _update, saving, _error, patch) => {
        const {
          defaultSandboxMode,
          defaultApprovalMode,
          permissions,
          sandbox,
          bashTimeoutSeconds
        } = value
        const classifier = permissions.autoClassify
        const changeClassifier = (delta: Partial<AutoClassifySettings>): Promise<boolean> =>
          patch((current) => ({
            permissions: { autoClassify: { ...current.permissions.autoClassify, ...delta } }
          }))
        const changeClassifierRules = (
          bucket: RuleBucketKey,
          nextItems: string[]
        ): Promise<boolean> =>
          patch((current) => ({
            permissions: {
              autoClassify: {
                ...current.permissions.autoClassify,
                rules: {
                  ...current.permissions.autoClassify.rules,
                  [bucket]: nextItems
                }
              }
            }
          }))
        const atDefaults = isAtDefaults(value)
        const selectedDefaultApproval: Exclude<ApprovalMode, 'dont-ask'> =
          defaultApprovalMode === 'dont-ask' ? 'ask' : defaultApprovalMode

        const changePermissions = (delta: Partial<typeof permissions>): void => {
          void patch((current) => ({
            permissions: { ...current.permissions, ...delta }
          }))
        }

        return (
          <>
            <SettingsSectionCard
              anchorId="settings-permissions-defaults"
              contentClassName={settingsRowListClass}
              description="Default containment and approval posture applied when starting a new conversation."
              padded={false}
              title="New chat defaults"
            >
              <SettingsRow
                help="Controls filesystem and command isolation bounds for new conversations."
                title="Default sandbox mode"
              >
                <SettingsSegmentedControl
                  aria-label="Default sandbox mode"
                  disabled={saving}
                  onValueChange={(nextSandboxMode: SandboxMode) => {
                    void patch((current) => ({
                      defaultSandboxMode: nextSandboxMode,
                      defaultPermissionMode: toLegacyPermissionMode({
                        sandboxMode: nextSandboxMode,
                        approvalMode: current.defaultApprovalMode
                      })
                    }))
                  }}
                  options={DEFAULT_SANDBOX_OPTIONS}
                  value={defaultSandboxMode}
                />
              </SettingsRow>
              <SettingsRow
                help="Controls how tool requests are reviewed in new conversations. Auto requires OS sandboxing."
                title="Default approval mode"
              >
                <SettingsSegmentedControl
                  aria-label="Default approval mode"
                  disabled={saving}
                  onValueChange={(nextApprovalMode: Exclude<ApprovalMode, 'dont-ask'>) => {
                    void patch((current) => ({
                      defaultApprovalMode: nextApprovalMode,
                      defaultPermissionMode: toLegacyPermissionMode({
                        sandboxMode: current.defaultSandboxMode,
                        approvalMode: nextApprovalMode
                      })
                    }))
                  }}
                  options={DEFAULT_APPROVAL_OPTIONS}
                  value={selectedDefaultApproval}
                />
              </SettingsRow>
            </SettingsSectionCard>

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
              title="Auto Mode & Classifier"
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
                key={`primary-${classifier.model ?? ''}`}
                onChange={(model) => void changeClassifier({ model: model ?? undefined })}
                title="Approval model"
                value={classifier.model ?? null}
              />
              <BackgroundModel
                disabled={saving}
                help="Optional fast Stage 1 triage model run before escalating ambiguous actions to the primary approval model."
                key={`stage1-${classifier.stage1Model ?? ''}`}
                onChange={(stage1Model) =>
                  void changeClassifier({ stage1Model: stage1Model ?? undefined })
                }
                title="Stage 1 fast model"
                value={classifier.stage1Model ?? null}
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

              <div className="space-y-4 border-t border-border-hairline pt-4">
                <div className="px-4">
                  <h4 className="text-xs font-medium tracking-wide text-text-tertiary uppercase">
                    Auto Mode rules
                  </h4>
                </div>
                {AUTO_MODE_RULE_BUCKETS.map((spec) => (
                  <AutoModeRuleList
                    items={classifier.rules[spec.key]}
                    key={spec.key}
                    onChange={(nextItems) => void changeClassifierRules(spec.key, nextItems)}
                    saving={saving}
                    spec={spec}
                  />
                ))}
              </div>
            </SettingsSectionCard>

            <PermissionsGrantsSection />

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
                    defaultPermissionMode: DEFAULT_AGENTS.defaultPermissionMode,
                    defaultSandboxMode: DEFAULT_AGENTS.defaultSandboxMode,
                    defaultApprovalMode: DEFAULT_AGENTS.defaultApprovalMode,
                    permissions: {
                      ...DEFAULT_PERMISSIONS,
                      autoClassify: {
                        ...DEFAULT_PERMISSIONS.autoClassify,
                        model: undefined,
                        stage1Model: undefined
                      }
                    },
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
