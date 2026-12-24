import { type ConversationTranscriptSource, usePendingApprovals } from '@renderer/hooks/chat'
import * as React from 'react'

import { ComposerApprovalContext } from './composer-approval-context'

const ToolPermissionCard = React.lazy(async () => {
  const module = await import('../conversation/tools/tool-permission-card')
  return { default: module.ToolPermissionCard }
})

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
  const visible = isActive && Boolean(current)

  React.useEffect(() => {
    setApprovalActive?.(visible)
    return () => setApprovalActive?.(false)
  }, [setApprovalActive, visible])

  if (!visible || !current) return null

  return (
    <section aria-label="Pending tool approval" className="mb-2" role="group">
      <React.Suspense fallback={null}>
        <ToolPermissionCard
          key={current.approvalId}
          permission={current}
          pendingPosition={pending.length > 1 ? `1 of ${pending.length}` : undefined}
          isActive
          onRespond={respond}
        />
      </React.Suspense>
    </section>
  )
}

export { ChatApproval }
