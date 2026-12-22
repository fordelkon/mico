import { Badge } from '@mico/ui'
import { type ConversationTranscriptSource, usePendingApprovals } from '@renderer/hooks/chat'
import * as React from 'react'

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
  const current = pending[0]
  if (!isActive || !current) return null

  return (
    <section aria-label="Pending tool approval" className="mb-2" role="group">
      {pending.length > 1 ? (
        <div className="mb-1.5 flex items-center justify-between gap-2 px-1 text-xs text-text-secondary">
          <span className="font-medium">Pending approvals</span>
          <Badge variant="warning" size="sm" ink={false} className="ll-num">
            {`1 of ${pending.length}`}
          </Badge>
        </div>
      ) : null}
      <React.Suspense fallback={null}>
        <ToolPermissionCard
          key={current.approvalId}
          permission={current}
          isActive
          onRespond={respond}
        />
      </React.Suspense>
    </section>
  )
}

export { ChatApproval }
