import { type ConversationTranscriptSource, usePendingApprovals } from '@renderer/hooks/chat'
import { useSelectedSubagentId, useSessionSubagentSummary } from '@renderer/stores'
import * as React from 'react'

import {
  ToolPermissionCard,
  type ToolPermissionOriginContext
} from '../conversation/tools/tool-permission-card'
import { ComposerApprovalContext } from './composer-approval-context'

/** Pending decisions belong to the active turn's composer, outside the transcript scroll area. */
function ChatApproval({
  source,
  isActive,
  sessionId,
  agentsTabOpen = false,
  isNarrowViewport = false,
  onOpenAgent
}: {
  source: ConversationTranscriptSource
  isActive: boolean
  sessionId?: string
  agentsTabOpen?: boolean
  isNarrowViewport?: boolean
  onOpenAgent?: (runId: string) => void
}): React.JSX.Element | null {
  const { pending, respond } = usePendingApprovals(source)
  const setApprovalActive = React.useContext(ComposerApprovalContext)
  const selectedSubagentId = useSelectedSubagentId(agentsTabOpen ? sessionId : null)
  const subagentSummary = useSessionSubagentSummary(agentsTabOpen ? sessionId : null)
  const current = pending[0]
  const nextPending = pending[1]
  const visible = isActive && Boolean(current)

  React.useEffect(() => {
    setApprovalActive?.(visible)
    return () => setApprovalActive?.(false)
  }, [setApprovalActive, visible])

  if (!visible || !current) return null

  const nextPreview = nextPending
    ? nextPending.mcp
      ? nextPending.mcp.serverName
      : nextPending.toolName
    : undefined

  const sourceSubagent = current.sourceSubagent
  const originContext: ToolPermissionOriginContext | undefined = sourceSubagent
    ? {
        workerLabel: sourceSubagent.subagentRunId,
        role: sourceSubagent.role,
        onJumpToWorker: onOpenAgent ? () => onOpenAgent(sourceSubagent.subagentRunId) : undefined
      }
    : undefined

  const inspectedRunId = agentsTabOpen
    ? (selectedSubagentId ?? (!isNarrowViewport ? subagentSummary.firstAttentionRunId : null))
    : null
  const shownInAgentsTab = Boolean(
    agentsTabOpen &&
      sourceSubagent &&
      inspectedRunId &&
      inspectedRunId === sourceSubagent.subagentRunId
  )

  return (
    <section aria-label="Pending tool approval" className="mb-2" role="group">
      <ToolPermissionCard
        key={current.approvalId}
        enableGlobalShortcuts={!shownInAgentsTab}
        isActive
        nextPreview={nextPreview}
        originContext={originContext}
        pendingPosition={pending.length > 1 ? `1 of ${pending.length}` : undefined}
        permission={current}
        onRespond={respond}
      />
    </section>
  )
}

export { ChatApproval }
