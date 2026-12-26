import { redactSecrets } from '@mico/coding-agent'
import { IpcError, type SubagentStreamEvent } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { SubagentIpcEvent } from '@shared/ipc/schemas/agents'
import type { IpcMainInvokeEvent } from 'electron'

import {
  type CoalescedSubagentEventSender,
  createCoalescedSubagentEventSender,
  sendIpcEvent
} from '../event-emitter'
import type { RendererSenderGate } from '../renderer-sender-gate'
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

type AgentsHandlerServices = Pick<IpcServices, 'sessionHost'> & {
  senderGate: RendererSenderGate
}

const AGENTS_EVENTS_CLEANUP_KEY = 'agents:events'
const MAX_TRACKED_RUN_STEPS = 512

const activeSendersByGate = new WeakMap<RendererSenderGate, Set<number>>()

function getActiveSenders(senderGate: RendererSenderGate): Set<number> {
  let active = activeSendersByGate.get(senderGate)
  if (!active) {
    active = new Set<number>()
    activeSendersByGate.set(senderGate, active)
  }
  return active
}

function toSubagentIpcEvent(
  sessionId: string,
  event: SubagentStreamEvent,
  stepByRunId: Map<string, number>
): SubagentIpcEvent {
  switch (event.type) {
    case 'run_snapshot':
      stepByRunId.set(event.run.runId, event.run.budget.stepsUsed)
      if (stepByRunId.size > MAX_TRACKED_RUN_STEPS) {
        const oldest = stepByRunId.keys().next().value
        if (oldest !== undefined) stepByRunId.delete(oldest)
      }
      return {
        type: 'subagent.upsert',
        sessionId,
        run: event.run
      }
    case 'event':
      return {
        type: 'subagent.event',
        sessionId,
        event:
          event.event.kind === 'message_sent' && event.event.message
            ? { ...event.event, message: redactSecrets(event.event.message).text.slice(0, 4_096) }
            : event.event
      }
    case 'output_delta':
      return {
        type: 'subagent.delta',
        sessionId,
        subagentRunId: event.runId,
        workerId: event.workerId,
        stream: 'output',
        step: stepByRunId.get(event.runId) ?? 0,
        delta: event.delta,
        timestamp: event.timestamp
      }
  }
}

/**
 * Lazily attaches a coalesced `agents:event` push stream subscription for `sender`,
 * deduplicated per `(senderGate, sender.id)` and automatically cleaned up on renderer
 * crash, main-frame navigation, or destruction.
 */
function ensureSubagentEventsAttached(
  sender: IpcMainInvokeEvent['sender'],
  { senderGate, sessionHost }: AgentsHandlerServices
): void {
  if (!sessionHost.subscribeSubagentEvents) return
  const senderFrame = sender.mainFrame
  if (!senderFrame || sender.isDestroyed() || senderFrame.isDestroyed()) return
  const activeSenders = getActiveSenders(senderGate)
  if (activeSenders.has(sender.id)) return

  let unsubscribe: (() => void) | undefined
  let unregisterGateCleanup: (() => void) | undefined
  let coalesced: CoalescedSubagentEventSender | undefined
  const stepByRunId = new Map<string, number>()

  const detach = (): void => {
    if (!activeSenders.delete(sender.id)) return
    coalesced?.dispose()
    coalesced = undefined
    stepByRunId.clear()
    const unregister = unregisterGateCleanup
    unregisterGateCleanup = undefined
    unregister?.()
    const stop = unsubscribe
    unsubscribe = undefined
    stop?.()
  }

  coalesced = createCoalescedSubagentEventSender(sender, (frame) => {
    if (sender.isDestroyed() || senderFrame.isDestroyed()) {
      detach()
      return
    }
    try {
      const delivered = sendIpcEvent(sender, IpcChannel.Agents_Event, frame)
      if (!delivered && sender.isDestroyed()) {
        detach()
      }
    } catch {
      detach()
    }
  })

  unsubscribe = sessionHost.subscribeSubagentEvents((sessionId, streamEvent) => {
    if (sender.isDestroyed() || senderFrame.isDestroyed()) {
      detach()
      return
    }
    coalesced?.emit(toSubagentIpcEvent(sessionId, streamEvent, stepByRunId))
  })
  activeSenders.add(sender.id)
  unregisterGateCleanup = senderGate.registerCleanup(sender, AGENTS_EVENTS_CLEANUP_KEY, detach)
}

function createAgentHandlers({
  senderGate,
  sessionHost
}: AgentsHandlerServices): DomainHandlers<AgentsChannel> {
  const attach = (event: IpcMainInvokeEvent): void => {
    ensureSubagentEventsAttached(event.sender, { senderGate, sessionHost })
  }

  return {
    [IpcChannel.Agents_ListRuns]: (input, { event }) => {
      if (!sessionHost.listSubagentRuns) {
        throw new IpcError('UNAVAILABLE', 'Subagent run listing is unavailable.')
      }
      attach(event)
      return sessionHost.listSubagentRuns(input)
    },
    [IpcChannel.Agents_GetRunDetail]: (input, { event }) => {
      if (!sessionHost.getSubagentRunDetail) {
        throw new IpcError('UNAVAILABLE', 'Subagent run inspection is unavailable.')
      }
      attach(event)
      return sessionHost.getSubagentRunDetail(input)
    },
    [IpcChannel.Agents_Steer]: (input, { event }) => {
      if (!sessionHost.steerSubagent) {
        throw new IpcError('UNAVAILABLE', 'Subagent steering is unavailable.')
      }
      attach(event)
      return sessionHost.steerSubagent(input)
    },
    [IpcChannel.Agents_WrapUp]: (input, { event }) => {
      if (!sessionHost.wrapUpSubagent) {
        throw new IpcError('UNAVAILABLE', 'Subagent wrap-up is unavailable.')
      }
      attach(event)
      return sessionHost.wrapUpSubagent(input)
    },
    [IpcChannel.Agents_Abort]: (input, { event }) => {
      if (!sessionHost.abortSubagent) {
        throw new IpcError('UNAVAILABLE', 'Subagent abort is unavailable.')
      }
      attach(event)
      return sessionHost.abortSubagent(input)
    },
    [IpcChannel.Agents_Resume]: (input, { event }) => {
      if (!sessionHost.resumeSubagent) {
        throw new IpcError('UNAVAILABLE', 'Subagent resume is unavailable.')
      }
      attach(event)
      return sessionHost.resumeSubagent(input)
    },
    [IpcChannel.Agents_WorktreeDiff]: (input, { event }) => {
      if (!sessionHost.inspectSubagentWorktreeDiff) {
        throw new IpcError('UNAVAILABLE', 'Subagent worktree diff inspection is unavailable.')
      }
      attach(event)
      return sessionHost.inspectSubagentWorktreeDiff(input)
    },
    [IpcChannel.Agents_MergeWorktree]: (input, { event }) => {
      if (!sessionHost.mergeSubagentWorktree) {
        throw new IpcError('UNAVAILABLE', 'Subagent worktree merge is unavailable.')
      }
      attach(event)
      return sessionHost.mergeSubagentWorktree(input)
    },
    [IpcChannel.Agents_DiscardWorktree]: (input, { event }) => {
      if (!sessionHost.discardSubagentWorktree) {
        throw new IpcError('UNAVAILABLE', 'Subagent worktree discard is unavailable.')
      }
      attach(event)
      return sessionHost.discardSubagentWorktree(input)
    }
  }
}

export { createAgentHandlers, ensureSubagentEventsAttached }
