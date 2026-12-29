import type { ContextMeasurement } from '@mico/protocol'
import { type ConversationTranscriptSource, useConversationTranscript } from '@renderer/hooks/chat'
import { useSessionContextMeasurement, useSessionSubagentSummary } from '@renderer/stores'
import type { ChatAPI } from '@shared/ipc/contracts'
import * as React from 'react'
import type { ExternalStepSelection } from './conversation/use-context-projections'
import { extractChatFileActivity } from './workspace-dock/chat-file-activity'
import { extractLatestTaskProgress } from './workspace-dock/task-progress-summary'
import { WorkspaceDock, type WorkspaceDockTab } from './workspace-dock/workspace-dock'

interface SubscribedWorkspaceDockProps {
  agentChat?: { expanded: boolean; toggle: () => void }
  source: ConversationTranscriptSource | null
  sessionId: string
  projectId: string | null
  projectRootPath: string | null
  activeTab: WorkspaceDockTab
  onTabChange: (tab: WorkspaceDockTab) => void
  contextMeasurement?: ContextMeasurement
  isResponding?: boolean
  externalSelection?: ExternalStepSelection | null
  onCompact?: () => void
  canCompact?: boolean
  onOpenExternalFile?: (relativePath: string) => void
  externalEditorLabel?: string
  onOpenExternalTerminal?: () => void
  externalTerminalLabel?: string
  terminalRunningCount: number
  onRespondApproval?: ChatAPI['respondToPermission']
  availableWidth: number
  isNarrowViewport: boolean
  open: boolean
  onClose: () => void
}

const SubscribedWorkspaceDock = React.memo(function SubscribedWorkspaceDock({
  agentChat,
  source,
  sessionId,
  projectId,
  projectRootPath,
  activeTab,
  onTabChange,
  contextMeasurement,
  isResponding,
  externalSelection,
  onCompact,
  canCompact,
  onOpenExternalFile,
  externalEditorLabel,
  onOpenExternalTerminal,
  externalTerminalLabel,
  terminalRunningCount,
  onRespondApproval,
  availableWidth,
  isNarrowViewport,
  open,
  onClose
}: SubscribedWorkspaceDockProps): React.JSX.Element | null {
  const { messages } = useConversationTranscript(open ? source : null, { throttleMs: 250 })
  const subagentSummary = useSessionSubagentSummary(sessionId || null)
  const storeContextMeasurement = useSessionContextMeasurement(
    contextMeasurement === undefined ? sessionId || null : null
  )
  const resolvedContextMeasurement = contextMeasurement ?? storeContextMeasurement
  const fileActivity = React.useMemo(
    () => extractChatFileActivity(messages, projectRootPath),
    [messages, projectRootPath]
  )
  const blockerCount = React.useMemo(
    () => extractLatestTaskProgress(messages)?.blockers.length ?? 0,
    [messages]
  )
  // Only `changes` and `plan` read `messages` directly. Hold the previous array reference
  // (updating only when message count changes) while viewing `agents`, `files`, `terminal`,
  // or `context` so `WorkspaceDock` bails out of 250ms streaming ticks completely.
  const tabNeedsLiveTranscript = activeTab === 'changes' || activeTab === 'plan'
  const [cachedDockMessages, setCachedDockMessages] = React.useState<{
    readonly sessionId: string
    readonly messages: readonly (typeof messages)[number][]
  }>(() => ({ sessionId, messages }))
  let dockMessages = messages
  if (!tabNeedsLiveTranscript) {
    if (
      cachedDockMessages.sessionId === sessionId &&
      cachedDockMessages.messages.length === messages.length
    ) {
      dockMessages = cachedDockMessages.messages
    } else {
      setCachedDockMessages({ sessionId, messages })
    }
  } else if (
    cachedDockMessages.sessionId !== sessionId ||
    cachedDockMessages.messages !== messages
  ) {
    setCachedDockMessages({ sessionId, messages })
  }

  return (
    <WorkspaceDock
      activeTab={activeTab}
      agentChat={agentChat}
      availableWidth={availableWidth}
      blockerCount={blockerCount}
      canCompact={canCompact && messages.length > 0}
      contextMeasurement={resolvedContextMeasurement}
      externalEditorLabel={externalEditorLabel}
      externalSelection={externalSelection}
      externalTerminalLabel={externalTerminalLabel}
      fileActivity={fileActivity}
      isNarrowViewport={isNarrowViewport}
      isResponding={isResponding}
      messages={dockMessages}
      open={open}
      projectId={projectId}
      projectRootPath={projectRootPath}
      sessionId={sessionId}
      subagentSummary={subagentSummary}
      terminalRunningCount={terminalRunningCount}
      onClose={onClose}
      onCompact={onCompact}
      onOpenExternalFile={onOpenExternalFile}
      onOpenExternalTerminal={onOpenExternalTerminal}
      onRespondApproval={onRespondApproval}
      onTabChange={onTabChange}
    />
  )
})

export { SubscribedWorkspaceDock }
