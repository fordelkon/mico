import { IpcChannel } from '@shared/IpcChannel'

import { createCoalescedTurnEventSender } from '../event-emitter'
import type { RendererSenderGate } from '../renderer-sender-gate'
import { ensureSubagentEventsAttached } from './agents'
import type { DomainHandlers, IpcServices } from './types'

type ChatChannel =
  | IpcChannel.Chat_StartTurn
  | IpcChannel.Chat_GetSkillCatalog
  | IpcChannel.Chat_GetCapabilities
  | IpcChannel.Chat_RespondToPermission
  | IpcChannel.Chat_SteerTurn
  | IpcChannel.Chat_ListSteering
  | IpcChannel.Chat_AbortTurn

type ChatHandlerServices = Pick<
  IpcServices,
  'activity' | 'preferences' | 'sessionHost' | 'workspace'
> & {
  senderGate: RendererSenderGate
}

function createChatHandlers({
  activity,
  preferences,
  senderGate,
  sessionHost,
  workspace
}: ChatHandlerServices): DomainHandlers<ChatChannel> {
  return {
    [IpcChannel.Chat_StartTurn]: (request, { event, window }) => {
      const ownerId = String(event.sender.id)
      ensureSubagentEventsAttached(event.sender, { senderGate, sessionHost })
      const { emitTurnEvent, emitTitleUpdate } = senderGate.connectTurn(event)
      const coalesced = createCoalescedTurnEventSender(event.sender, emitTurnEvent, {
        sessionId: request.sessionId
      })
      const unregisterCoalescer = senderGate.registerCleanup(
        event.sender,
        `turn-coalescer:${request.requestId}`,
        () => {
          coalesced.dispose()
        }
      )
      const senderId = event.sender.id

      if (request.thinkingEffort && preferences.patchDesktop) {
        const nextEffort = request.thinkingEffort
        void preferences
          .patchDesktop((current) =>
            current.lastThinkingEffort === nextEffort
              ? current
              : { ...current, lastThinkingEffort: nextEffort }
          )
          .catch(() => undefined)
      }

      const hasDedicatedSubagentStream = Boolean(sessionHost.subscribeSubagentEvents)
      activity.begin(window, request.requestId)
      try {
        sessionHost.agent.startTurn(
          { ownerId, request },
          (item) => {
            if (item.type !== 'subagent' || !hasDedicatedSubagentStream) {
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
