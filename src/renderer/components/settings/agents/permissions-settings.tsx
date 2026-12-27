import { SANDBOX_MODES } from '@mico/protocol'
import { Badge, Button, Input, Toggle } from '@mico/ui'
import {
  ACCESS_LABELS,
  approvalModeDescription,
  approvalModeLabel,
  PRIMARY_APPROVAL_MODES,
  sandboxNotice
} from '@renderer/lib/permission-modes'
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
import {
  SettingsAdvancedDisclosure,
  SettingsCardAlert,
  SettingsSectionCard
} from '../settings-shell'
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
}

interface RuleBucketSpec {
  key: RuleBucketKey
  label: string
  help: string
  placeholder: string
}

const DEFAULT_SANDBOX_OPTIONS = SANDBOX_MODES.map((value) => ({
  value,
  label: ACCESS_LABELS[value]
}))

const DEFAULT_APPROVAL_OPTIONS = PRIMARY_APPROVAL_MODES.map((mode) => ({
  label: approvalModeLabel(mode),
  value: mode
}))

const TOOL_GROUPS: readonly ToolGroupSpec[] = [
  { key: 'read', label: 'Read and search', tooltip: 'Includes reads by subagents.' },
  { key: 'change', label: 'Edit and write', tooltip: 'Applies to direct file edits.' },
  {
    key: 'shell',
    label: 'Shell commands',
    tooltip: 'Commands can access files independently of file tools.'
  },
  { key: 'mcp', label: 'MCP calls', tooltip: 'Send arguments to an external MCP server.' },
  { key: 'memory', label: 'Memory changes', tooltip: 'Save, update or forget a memory.' }
]

const STANDARD_OPTIONS: readonly SegmentedOption<PermissionChoice>[] = [
  { value: 'default', label: 'Follow chat' },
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
    help: 'Describe the workspace to the review model.',
    placeholder: 'Local development repo with disposable test fixtures'
  },
  {
    key: 'allow',
    label: 'Allow rules',
    help: 'Actions the model may approve.',
    placeholder: 'Allow running pnpm vitest and typecheck scripts'
  },
  {
    key: 'softDeny',
    label: 'Ask rules',
    help: 'Actions that should pause and ask for your manual review.',
    placeholder: 'Ask before installing packages or changing lockfiles'
  },
  {
    key: 'hardDeny',
    label: 'Block rules',
    help: 'Actions the model should deny.',
    placeholder: 'Never push directly to main or drop database tables'
  }
]

const MAX_RULES_PER_BUCKET = 32
const DEFAULT_PERMISSIONS = DEFAULT_AGENTS.permissions
const DEFAULT_SANDBOX = DEFAULT_AGENTS.sandbox
const DEFAULT_BASH_TIMEOUT = DEFAULT_AGENTS.bashTimeoutSeconds

function reviewChangeCount(classifier: AutoClassifySettings): number {
  return (
    Number(Boolean(classifier.model)) +
    Number(Boolean(classifier.stage1Model)) +
    CLASSIFIER_LIMITS.filter(({ key }) => classifier[key] !== DEFAULT_PERMISSIONS.autoClassify[key])
      .length +
    Object.values(classifier.rules).filter((rules) => rules.length > 0).length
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
    reviewChangeCount(permissions.autoClassify) === 0 &&
    sandbox.mode === DEFAULT_SANDBOX.mode &&
    sandbox.failClosed === DEFAULT_SANDBOX.failClosed &&
    sandbox.denyNetwork === DEFAULT_SANDBOX.denyNetwork &&
    sandbox.networkPolicy === DEFAULT_SANDBOX.networkPolicy &&
    sandbox.allowedDomains.length === 0 &&
    !sandbox.mxcToolRoots?.length &&
    !sandbox.macToolBins?.length &&
    !sandbox.mxcReadGitMetadata &&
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
    <PolicyPage title="Permissions">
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
        const notice = sandboxNotice(
          defaultSandboxMode,
          defaultApprovalMode,
          sandbox,
          detectedSandbox
        )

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
              padded={false}
              title="New chats"
            >
              <SettingsRow
                help={approvalModeDescription(defaultApprovalMode)}
                title="Approval"
                badge={
                  PRIMARY_APPROVAL_MODES.some((mode) => mode === defaultApprovalMode) ? null : (
                    <Badge ink={false} size="sm" variant="secondary">
                      {approvalModeLabel(defaultApprovalMode)}
                    </Badge>
                  )
                }
              >
                <SettingsSegmentedControl
                  aria-label="Default approval mode"
                  disabled={saving}
                  onValueChange={(defaultApprovalMode) => void patch({ defaultApprovalMode })}
                  options={DEFAULT_APPROVAL_OPTIONS}
                  value={defaultApprovalMode}
                />
              </SettingsRow>
              <SettingsRow
                help={
                  defaultSandboxMode === 'read-only'
                    ? 'Pause automatic edits.'
                    : defaultSandboxMode === 'workspace-write'
                      ? 'Allow edits in the workspace.'
                      : undefined
                }
                title="Access"
              >
                <SettingsSegmentedControl
                  aria-label="Default sandbox mode"
                  disabled={saving}
                  onValueChange={(defaultSandboxMode) => void patch({ defaultSandboxMode })}
                  options={DEFAULT_SANDBOX_OPTIONS}
                  value={defaultSandboxMode}
                />
              </SettingsRow>
              {notice ? (
                <SettingsCardAlert role="status" variant="warning">
                  {notice}
                </SettingsCardAlert>
              ) : null}
            </SettingsSectionCard>

            <SettingsSectionCard
              anchorId="settings-permissions-tools"
              contentClassName={settingsRowListClass}
              description="Always ask and Block override the chat mode."
              padded={false}
              title="Tool exceptions"
            >
              {TOOL_GROUPS.map(({ key, label, tooltip }) => (
                <SettingsRow tooltip={tooltip} key={key} title={label}>
                  <SettingsSegmentedControl
                    aria-label={label}
                    disabled={saving}
                    onValueChange={(choice) => changePermissions({ [key]: choice })}
                    options={STANDARD_OPTIONS}
                    value={permissions[key]}
                  />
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
              padded={false}
              title="Safeguards"
            >
              {permissions.shell === 'default' ? (
                <SettingsRow
                  help="Request can run read-only commands and sandboxed checks. Other scripts need approval or a saved grant."
                  htmlFor={autoAllowId}
                  title="Skip prompts for routine checks"
                  tooltip="Includes git status, git diff, ls and rg. Version checks like node -v also require an active sandbox with restricted networking. Approval does not change which folders the sandbox can read."
                >
                  <Toggle
                    aria-label="Skip prompts for routine checks"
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
                help="Covers files such as .env and .npmrc."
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
                help="Reject destructive commands without prompting."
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
              description="If Auto or Turbo cannot finish a review, Mico asks you."
              padded={false}
              title="Model review"
            >
              <SettingsAdvancedDisclosure
                revealFor={['permissions-classifier']}
                title="Models, rules and limits"
                defaultOpen={false}
                customizedCount={reviewChangeCount(classifier)}
              >
                <p className="px-4 text-xs leading-relaxed text-text-secondary">
                  Review models receive your instructions, recent decisions, workspace paths and
                  proposed tool inputs. Each review may incur charges.
                </p>
                <BackgroundModel
                  disabled={saving}
                  help="Reviews actions flagged by the fast model."
                  key={`primary-${classifier.model ?? ''}`}
                  onChange={(model) => void changeClassifier({ model: model ?? undefined })}
                  title="Approval model"
                  value={classifier.model ?? null}
                />
                <BackgroundModel
                  disabled={saving}
                  defaultLabel="Automatic"
                  help="Uses a fast model from the same provider when available."
                  key={`stage1-${classifier.stage1Model ?? ''}`}
                  onChange={(stage1Model) =>
                    void changeClassifier({ stage1Model: stage1Model ?? undefined })
                  }
                  title="Fast review model"
                  value={classifier.stage1Model ?? null}
                />
                {CLASSIFIER_LIMITS.map((limit) => (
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
                ))}

                <div className="space-y-4 border-t border-border-hairline pt-4">
                  <div className="px-4">
                    <p className="text-xs leading-relaxed text-text-secondary">
                      These rules guide the model. Use tool exceptions or hooks for mandatory
                      checks.
                    </p>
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
              </SettingsAdvancedDisclosure>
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
                    sandbox: {
                      ...DEFAULT_SANDBOX,
                      mxcToolRoots: [],
                      macToolBins: [],
                      mxcReadGitMetadata: false
                    },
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
