import { IpcChannel } from '@shared/IpcChannel'
import type { IpcMainInvokeEvent } from 'electron'

import type { RendererSenderGate } from '../transport/renderer-sender-gate'
import { createCoalescedSubagentEventSender } from '../transport/stream-coalescer'
import {
  redactAgentReport,
  redactMilestone,
  redactSubagentDelta,
  toSubagentIpcEvent
} from './subagent-stream'
import type { DomainHandlers, IpcServices } from './types'

type AgentsChannel =
  | IpcChannel.Agents_ListRuns
  | IpcChannel.Agents_GetRunDetail
  | IpcChannel.Agents_Steer
  | IpcChannel.Agents_WrapUp
  | IpcChannel.Agents_Abort
  | IpcChannel.Agents_Resume
  | IpcChannel.Agents_WorktreeDiff
  | IpcChannel.Agents_MergeWorktree
  | IpcChannel.Agents_DiscardWorktree

type SubagentEventAttacher = (sender: IpcMainInvokeEvent['sender']) => void

type SubagentEventStreamServices = Pick<IpcServices, 'sessionHost'> & {
  senderGate: RendererSenderGate
}

type AgentsHandlerServices = Pick<IpcServices, 'sessionHost'> & {
  attachSubagentEvents: SubagentEventAttacher
}

const AGENTS_EVENTS_CLEANUP_KEY = 'agents:events'

/**
 * Builds an idempotent sender subscription attacher for the coalesced
 * `agents:event` push stream, backed by `RendererSenderGate`.
 */
function createSubagentEventAttacher({
  senderGate,
  sessionHost
}: SubagentEventStreamServices): SubagentEventAttacher {
  return (sender) => {
    senderGate.ensureSubscription(
      sender,
      AGENTS_EVENTS_CLEANUP_KEY,
      ({ isAlive, detach, send }) => {
        const stepByRunId = new Map<string, number>()
        const coalesced = createCoalescedSubagentEventSender(
          sender,
          (frame) => {
            send(IpcChannel.Agents_Event, frame)
          },
          {
            // Redact secrets once on coalescer flush so secrets split across adjacent token
            // chunks are caught reliably while avoiding per-token regex sweeps.
            transformDelta: redactSubagentDelta
          }
        )
        const unsubscribe = sessionHost.subscribeSubagentEvents((sessionId, streamEvent) => {
          if (!isAlive()) {
            detach()
            return
          }
          coalesced.emit(toSubagentIpcEvent(sessionId, streamEvent, stepByRunId))
        })
        return () => {
          coalesced.dispose()
          stepByRunId.clear()
          unsubscribe()
        }
      }
    )
  }
}

function createAgentHandlers({
  attachSubagentEvents,
  sessionHost
}: AgentsHandlerServices): DomainHandlers<AgentsChannel> {
  return {
    [IpcChannel.Agents_ListRuns]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.listSubagentRuns(input).then((runs) => runs.map(redactAgentReport))
    },
    [IpcChannel.Agents_GetRunDetail]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.getSubagentRunDetail(input).then((detail) => ({
        ...detail,
        run: redactAgentReport(detail.run),
        events: detail.events.map(redactMilestone)
      }))
    },
    [IpcChannel.Agents_Steer]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.steerSubagent(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_WrapUp]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.wrapUpSubagent(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_Abort]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.abortSubagent(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_Resume]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.resumeSubagent(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_WorktreeDiff]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.inspectSubagentWorktreeDiff(input)
    },
    [IpcChannel.Agents_MergeWorktree]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.mergeSubagentWorktree(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_DiscardWorktree]: (input, { event }) => {
      attachSubagentEvents(event.sender)
      return sessionHost.discardSubagentWorktree(input).then(redactAgentReport)
    }
  }
}

export { createAgentHandlers, createSubagentEventAttacher }
