import {
  useConversationTranscript,
  useHasPendingApproval,
  type ConversationTranscriptSource
} from '@renderer/hooks/chat'
import type { MicoUIMessage } from '@renderer/types/chat'
import * as React from 'react'

import type { ToolPermissionData } from '@mico/coding-agent/contracts'
import type { ChatAPI } from '@shared/ipc/schemas/chat'
import { ToolPermissionCard } from '../conversation/tools/tool-permission-card'

const respondToPermission: ChatAPI['respondToPermission'] = (response) =>
  window.api.chat.respondToPermission(response)

const EMPTY_PERMISSIONS: readonly ToolPermissionData[] = []

function extractPendingPermissions(
  message: MicoUIMessage | undefined
): readonly ToolPermissionData[] {
  if (
    message?.role !== 'assistant' ||
    message.metadata?.completionState === 'complete' ||
    message.metadata?.completionState === 'stopped'
  )
    return EMPTY_PERMISSIONS

  // The stream normally replaces data parts by approval ID. Also honor the
  // latest decision if reconnecting delivers more than one part for that ID.
  const activeToolCallIds = new Set<string>()
  const permissions = new Map<string, ToolPermissionData>()
  for (const part of message.parts) {
    if (
      part.type === 'dynamic-tool' &&
      (part.state === 'input-available' || part.state === 'input-streaming')
    ) {
      activeToolCallIds.add(part.toolCallId)
    } else if (part.type === 'data-tool-permission') {
      permissions.set(part.data.approvalId, part.data)
    }
  }
  if (!permissions.size || !activeToolCallIds.size) return EMPTY_PERMISSIONS

  const pending: ToolPermissionData[] = []
  for (const permission of permissions.values()) {
    if (permission.state === 'pending' && activeToolCallIds.has(permission.toolCallId)) {
      pending.push(permission)
    }
  }
  return pending.length ? pending : EMPTY_PERMISSIONS
}

function ActiveChatApproval({
  source
}: {
  source: ConversationTranscriptSource
}): React.JSX.Element | null {
  const { messages } = useConversationTranscript(source)
  const message = messages.at(-1)
  const pendingPermissions = React.useMemo(() => extractPendingPermissions(message), [message])
  const pending = pendingPermissions[0]
  if (!pending) return null

  return (
    <section aria-label="Pending tool approval" className="mb-2" role="group">
      {pendingPermissions.length > 1 ? (
        <div className="mb-1.5 flex items-center justify-between px-1 text-xs text-text-secondary">
          <span className="font-medium">Pending approvals</span>
          <span className="rounded-full border border-border-subtle bg-surface-primary px-2 py-0.5 text-[11px] font-medium tabular-nums text-text-secondary">
            {`1 of ${pendingPermissions.length}`}
          </span>
        </div>
      ) : null}
      <ToolPermissionCard
        key={pending.approvalId}
        permission={pending}
        isActive
        onRespond={respondToPermission}
      />
    </section>
  )
}

/** Pending decisions belong to the active turn's composer, outside the transcript scroll area. */
function ChatApproval({
  source,
  isActive
}: {
  source: ConversationTranscriptSource
  isActive: boolean
}): React.JSX.Element | null {
  const hasPendingApproval = useHasPendingApproval(source)
  if (!isActive || !hasPendingApproval) return null
  return <ActiveChatApproval source={source} />
}

export { ChatApproval }
