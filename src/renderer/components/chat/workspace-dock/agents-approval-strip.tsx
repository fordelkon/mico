import type { SubagentRunRecord } from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import type { BubbledSubagentApproval } from '@renderer/stores'
import type { ChatAPI } from '@shared/ipc/contracts'
import { ShieldAlertIcon } from 'lucide-react'
import * as React from 'react'
import { ToolPermissionCard } from '../conversation/tools/tool-permission-card'
import { formatRoleLabel } from './use-agents-tab'

interface AgentsApprovalStripProps {
  readonly run: SubagentRunRecord
  readonly bubbledApproval: BubbledSubagentApproval | null
  readonly enableGlobalShortcuts?: boolean
  readonly onRespond?: ChatAPI['respondToPermission']
}

function AgentsApprovalStrip({
  run,
  bubbledApproval,
  enableGlobalShortcuts = true,
  onRespond
}: AgentsApprovalStripProps): React.JSX.Element | null {
  const respond = React.useCallback<ChatAPI['respondToPermission']>(
    (response) => {
      if (onRespond) return onRespond(response)
      return desktopApi.chat.respondToPermission(response)
    },
    [onRespond]
  )

  if (bubbledApproval?.permission && bubbledApproval.permission.state === 'pending') {
    const permission = bubbledApproval.permission
    return (
      <section
        aria-label="Pending subagent tool approval"
        className="shrink-0 border-b border-border-hairline bg-surface-well/35 p-3"
        role="group"
      >
        <ToolPermissionCard
          key={permission.approvalId}
          enableGlobalShortcuts={enableGlobalShortcuts}
          isActive
          originContext={{
            workerLabel: run.title || run.workerId,
            role: formatRoleLabel(run.role)
          }}
          permission={permission}
          onRespond={respond}
        />
      </section>
    )
  }

  if (run.state === 'waiting_approval') {
    return (
      <section
        aria-label="Pending subagent tool approval"
        className="flex shrink-0 items-start gap-2 border-b border-warning/30 bg-warning-surface/65 px-3 py-2 text-xs text-text-primary"
        role="status"
      >
        <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-text-primary">Waiting for tool approval</p>
          <p className="text-[11px] text-text-secondary">
            Approve or deny the pending tool request in the active turn to resume this agent.
          </p>
        </div>
      </section>
    )
  }

  return null
}

export { AgentsApprovalStrip, type AgentsApprovalStripProps }
