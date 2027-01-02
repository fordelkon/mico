import type { ThinkingSelection } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { IpcMainInvokeEvent } from 'electron'

import type { RendererSenderGate } from '../transport/renderer-sender-gate'
import { createCoalescedTurnEventSender } from '../transport/stream-coalescer'
import type { DomainHandlers, IpcServices } from './types'

type ChatChannel =
  | IpcChannel.Chat_StartTurn
  | IpcChannel.Chat_GetSkillCatalog
  | IpcChannel.Chat_GetCapabilities
  | IpcChannel.Chat_RespondToPermission
  | IpcChannel.Chat_SteerTurn
  | IpcChannel.Chat_ListSteering
  | IpcChannel.Chat_AbortTurn

type ChatHandlerServices = Pick<IpcServices, 'activity' | 'sessionHost' | 'workspace'> & {
  senderGate: RendererSenderGate
  attachSubagentEvents: (sender: IpcMainInvokeEvent['sender']) => void
  rememberThinkingEffort: (thinkingEffort: ThinkingSelection) => void
}

function createChatHandlers({
  activity,
  attachSubagentEvents,
  rememberThinkingEffort,
  senderGate,
  sessionHost,
  workspace
}: ChatHandlerServices): DomainHandlers<ChatChannel> {
  return {
    [IpcChannel.Chat_StartTurn]: (request, { event, window }) => {
      const ownerId = String(event.sender.id)
      attachSubagentEvents(event.sender)
      const { emitTurnEvent, emitTitleUpdate } = senderGate.connectTurn(event)
      const coalesced = createCoalescedTurnEventSender(event.sender, emitTurnEvent)
      const unregisterCoalescer = senderGate.registerCleanup(
        event.sender,
        `turn-coalescer:${request.requestId}`,
        () => {
          coalesced.dispose()
        }
      )
      const senderId = event.sender.id

      if (request.thinkingEffort) {
        rememberThinkingEffort(request.thinkingEffort)
      }

      activity.begin(window, request.requestId)
      try {
        sessionHost.agent.startTurn(
          { ownerId, request },
          (item) => {
            if (item.type !== 'subagent') {
              coalesced.emit(item)
            }
            if (item.type === 'finish' || item.type === 'error' || item.type === 'cancelled') {
              unregisterCoalescer()
              coalesced.dispose()
            }
            activity.observe(window, senderId, item)
          },
          emitTitleUpdate
        )
      } catch (error) {
        unregisterCoalescer()
        coalesced.dispose()
        activity.end(senderId, request.requestId)
        throw error
      }
    },
    [IpcChannel.Chat_GetSkillCatalog]: async ({ projectId }) => {
      if (!projectId) return { skills: [], diagnostics: [] }
      return workspace.skillCatalog(projectId)
    },
    [IpcChannel.Chat_GetCapabilities]: (sessionId) => sessionHost.agent.getCapabilities(sessionId),
    [IpcChannel.Chat_RespondToPermission]: (response, { event }) =>
      sessionHost.respondToPermission(String(event.sender.id), response),
    [IpcChannel.Chat_SteerTurn]: (request, { event }) =>
      sessionHost.agent.steerTurn({ ownerId: String(event.sender.id), request }),
    [IpcChannel.Chat_ListSteering]: (sessionId) => sessionHost.sessions.listSteering(sessionId),
    [IpcChannel.Chat_AbortTurn]: (requestId, { event }) =>
      sessionHost.agent.abortTurn({ ownerId: String(event.sender.id), requestId })
  }
}

export { createChatHandlers }
