import { Button, Toggle } from '@mico/ui'
import {
  type AgentSettings,
  AgentSettingsSchema,
  type toolGroups
} from '@shared/ipc/schemas/agent-settings'
import {
  BrainIcon,
  FilePenIcon,
  FileSearchIcon,
  KeyRoundIcon,
  LockKeyholeIcon,
  PlugIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  TerminalIcon
} from 'lucide-react'
import type * as React from 'react'
import { PolicyPage } from './policy-page'
import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsSectionCard } from '../settings-shell'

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

const DEFAULT_PERMISSIONS = AgentSettingsSchema.parse({}).permissions

function isDefaultPermissions(permissions: AgentSettings['permissions']): boolean {
  return (
    permissions.read === DEFAULT_PERMISSIONS.read &&
    permissions.change === DEFAULT_PERMISSIONS.change &&
    permissions.shell === DEFAULT_PERMISSIONS.shell &&
    permissions.mcp === DEFAULT_PERMISSIONS.mcp &&
    permissions.memory === DEFAULT_PERMISSIONS.memory &&
    permissions.protectSensitiveReads === DEFAULT_PERMISSIONS.protectSensitiveReads &&
    permissions.blockDangerousCommands === DEFAULT_PERMISSIONS.blockDangerousCommands
  )
}

function PermissionsSettings(): React.JSX.Element {
  return (
    <PolicyPage
      description="Set additional restrictions for new turns. Blocked tools stay blocked even if the chat allows edits."
      icon={<ShieldCheckIcon />}
      title="Permissions"
    >
      {(value, update) => {
        const { permissions } = value
        const atDefaults = isDefaultPermissions(permissions)
        const change = (patch: Partial<typeof permissions>): void => {
          void update({ ...value, permissions: { ...permissions, ...patch } })
        }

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
                      onValueChange={(choice) => change({ [key]: choice })}
                      options={REQUIRED_OPTIONS}
                      value={permissions[key] === 'block' ? 'block' : 'default'}
                    />
                  ) : (
                    <SettingsSegmentedControl
                      aria-label={label}
                      onValueChange={(choice) => change({ [key]: choice })}
                      options={STANDARD_OPTIONS}
                      value={permissions[key]}
                    />
                  )}
                </SettingsRow>
              ))}
            </SettingsSectionCard>

            <SettingsSectionCard
              contentClassName={settingsRowListClass}
              description="Safety checks applied before tool execution regardless of chat approval mode."
              icon={<LockKeyholeIcon />}
              padded={false}
              title="Extra protections"
            >
              <SettingsRow
                help="Require approval when the Read tool targets a recognized credential file, such as .env or .npmrc."
                icon={<KeyRoundIcon />}
                title="Ask before reading credentials"
              >
                <Toggle
                  aria-label="Ask before reading credentials"
                  checked={permissions.protectSensitiveReads}
                  ink={false}
                  onCheckedChange={(protectSensitiveReads) => change({ protectSensitiveReads })}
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
                  onCheckedChange={(blockDangerousCommands) => change({ blockDangerousCommands })}
                />
              </SettingsRow>
            </SettingsSectionCard>

            <div className="flex flex-wrap items-center justify-between gap-3 px-0.5">
              <p className="max-w-md text-xs leading-relaxed text-text-tertiary">
                Resetting permissions keeps your Chat tool selection, hooks and built-in approval
                requirements.
              </p>
              <Button
                disabled={atDefaults}
                ink={false}
                onClick={() => void update({ ...value, permissions: DEFAULT_PERMISSIONS })}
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
