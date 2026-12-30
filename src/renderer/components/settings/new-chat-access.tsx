import { SANDBOX_MODES } from '@mico/protocol'
import { Badge, Button } from '@mico/ui'
import {
  ACCESS_LABELS,
  approvalModeDescription,
  approvalModeLabel,
  PRIMARY_APPROVAL_MODES,
  sandboxNotice
} from '@renderer/lib/permission-modes'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import type { BashSandboxStatus } from '@shared/ipc/schemas/system-settings'
import type * as React from 'react'
import type { PolicyPatch } from './agents/policy-page'
import { settingsDeepHits } from './settings-catalog'
import { SettingsSegmentedControl } from './settings-controls'
import { useSettingsNavigation } from './settings-navigation'
import { SettingsRow } from './settings-row'
import { SettingsCardAlert } from './settings-shell'

const accessOptions = SANDBOX_MODES.map((value) => ({ value, label: ACCESS_LABELS[value] }))
const approvalOptions = PRIMARY_APPROVAL_MODES.map((value) => ({
  value,
  label: approvalModeLabel(value)
}))

function NewChatAccess({
  settings,
  detected,
  patch,
  saving
}: {
  settings: AgentSettings
  detected: BashSandboxStatus | undefined
  patch: PolicyPatch
  saving: boolean
}): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const { defaultApprovalMode, defaultSandboxMode, sandbox, toolAccess } = settings
  const notice = sandboxNotice(defaultSandboxMode, defaultApprovalMode, sandbox, detected)
  return (
    <>
      <SettingsRow
        title="Approval"
        help={approvalModeDescription(defaultApprovalMode)}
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
          options={approvalOptions}
          value={defaultApprovalMode}
        />
      </SettingsRow>
      <SettingsRow
        title="Access"
        help={
          defaultSandboxMode === 'read-only'
            ? 'Pause automatic edits.'
            : defaultSandboxMode === 'workspace-write'
              ? 'Allow edits in the workspace.'
              : undefined
        }
      >
        <SettingsSegmentedControl
          aria-label="Default sandbox mode"
          disabled={saving}
          onValueChange={(defaultSandboxMode) => void patch({ defaultSandboxMode })}
          options={accessOptions}
          value={defaultSandboxMode}
        />
      </SettingsRow>
      {toolAccess !== 'default' ? (
        <SettingsCardAlert
          role="status"
          variant="warning"
          action={
            navigate ? (
              <Button
                ink={false}
                size="xs"
                type="button"
                variant="outline"
                onClick={() =>
                  navigate(
                    'chat',
                    settingsDeepHits.find((hit) => hit.id === 'chat-tools')
                  )
                }
              >
                Manage tools
              </Button>
            ) : undefined
          }
        >
          {toolAccess === 'none'
            ? 'Chat settings disable all tools in every chat.'
            : 'Chat settings limit every chat to file reads and searches.'}
        </SettingsCardAlert>
      ) : null}
      {notice ? (
        <SettingsCardAlert role="status" variant="warning">
          {notice}
        </SettingsCardAlert>
      ) : null}
    </>
  )
}

export { NewChatAccess }
