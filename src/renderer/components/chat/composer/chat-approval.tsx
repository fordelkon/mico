import { type ConversationTranscriptSource, usePendingApprovals } from '@renderer/hooks/chat'
import * as React from 'react'

import { ToolPermissionCard } from '../conversation/tools/tool-permission-card'
import { ComposerApprovalContext } from './composer-approval-context'

/** Pending decisions belong to the active turn's composer, outside the transcript scroll area. */
function ChatApproval({
  source,
  isActive
}: {
  source: ConversationTranscriptSource
  isActive: boolean
}): React.JSX.Element | null {
  const { pending, respond } = usePendingApprovals(source)
  const setApprovalActive = React.useContext(ComposerApprovalContext)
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

  return (
    <section aria-label="Pending tool approval" className="mb-2" role="group">
      <ToolPermissionCard
        key={current.approvalId}
        permission={current}
        pendingPosition={pending.length > 1 ? `1 of ${pending.length}` : undefined}
        nextPreview={nextPreview}
        isActive
        onRespond={respond}
      />
    </section>
  )
}

export { ChatApproval }
