import { redactSecrets } from '@mico/coding-agent/primitives'
import {
  IpcError,
  type JsonObject,
  type SubagentEventRecord,
  type SubagentRunRecord,
  type SubagentStreamEvent
} from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { SubagentDeltaFrame, SubagentIpcEvent } from '@shared/ipc/schemas/agents'
import type { IpcMainInvokeEvent } from 'electron'
import * as z from 'zod'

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

// A control reply can carry a report both directly and inside its run snapshot.
// Keep the renderer's copy consistent with the redacted transcript, leaving stored history intact.
function redactAgentReport<T extends { summary?: string; error?: string; run?: SubagentRunRecord }>(
  value: T
): T {
  const result = { ...value }
  if (value.summary) result.summary = redactSecrets(value.summary).text
  if (value.error) result.error = redactSecrets(value.error).text
  if (value.run) result.run = redactAgentReport(value.run)
  return result
}

const REDACTABLE_PAYLOAD_KEYS = ['target', 'summary', 'errorLine', 'command'] as const
const NonEmptyStringSchema = z.string().min(1)
const JsonObjectSchema = z.record(z.string(), z.json())

function redactMilestonePayload(
  payload: SubagentEventRecord['payload']
): SubagentEventRecord['payload'] {
  if (!payload) return payload
  let nextPayload: JsonObject | undefined
  const ensureCopy = (): JsonObject => {
    if (!nextPayload) nextPayload = { ...payload }
    return nextPayload
  }

  for (const key of REDACTABLE_PAYLOAD_KEYS) {
    const parsed = NonEmptyStringSchema.safeParse(payload[key])
    if (parsed.success) {
      const redacted = redactSecrets(parsed.data).text
      if (redacted !== parsed.data) {
        ensureCopy()[key] = redacted
      }
    }
  }

  const parsedInput = JsonObjectSchema.safeParse(payload.input)
  if (parsedInput.success) {
    let inputChanged = false
    const nextInput: JsonObject = { ...parsedInput.data }
    for (const [key, value] of Object.entries(parsedInput.data)) {
      const parsedValue = NonEmptyStringSchema.safeParse(value)
      if (parsedValue.success) {
        const redacted = redactSecrets(parsedValue.data).text
        if (redacted !== parsedValue.data) {
          nextInput[key] = redacted
          inputChanged = true
        }
      }
    }
    if (inputChanged) {
      ensureCopy().input = nextInput
    }
  }

  return nextPayload ?? payload
}

function redactMilestone(event: SubagentEventRecord): SubagentEventRecord {
  const nextMessage = event.message
    ? redactSecrets(event.message).text.slice(0, 4_096)
    : event.message
  const nextPayload = redactMilestonePayload(event.payload)
  if (nextMessage === event.message && nextPayload === event.payload) {
    return event
  }
  const nextEvent: SubagentEventRecord = { ...event }
  if (nextMessage !== undefined) nextEvent.message = nextMessage
  if (nextPayload !== undefined) nextEvent.payload = nextPayload
  return nextEvent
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
        run: redactAgentReport(event.run)
      }
    case 'event':
      return {
        type: 'subagent.event',
        sessionId,
        event: redactMilestone(event.event)
      }
    case 'output_delta': {
      const toolCallId = event.toolCallId?.trim().slice(0, 200)
      const frame: SubagentDeltaFrame = {
        type: 'subagent.delta',
        sessionId,
        subagentRunId: event.runId,
        workerId: event.workerId,
        stream: event.stream ?? 'output',
        step: stepByRunId.get(event.runId) ?? 0,
        delta: event.delta ?? '',
        timestamp: event.timestamp
      }
      if (toolCallId) frame.toolCallId = toolCallId
      return frame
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

  coalesced = createCoalescedSubagentEventSender(
    sender,
    (frame) => {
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
    },
    {
      // Redact secrets once on coalescer flush so secrets split across adjacent token
      // chunks are caught reliably while avoiding per-token regex sweeps.
      transformDelta: (delta) => (delta ? redactSecrets(delta).text : '')
    }
  )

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
      return sessionHost.listSubagentRuns(input).then((runs) => runs.map(redactAgentReport))
    },
    [IpcChannel.Agents_GetRunDetail]: (input, { event }) => {
      if (!sessionHost.getSubagentRunDetail) {
        throw new IpcError('UNAVAILABLE', 'Subagent run inspection is unavailable.')
      }
      attach(event)
      return sessionHost.getSubagentRunDetail(input).then((detail) => ({
        ...detail,
        run: redactAgentReport(detail.run),
        events: detail.events.map(redactMilestone)
      }))
    },
    [IpcChannel.Agents_Steer]: (input, { event }) => {
      if (!sessionHost.steerSubagent) {
        throw new IpcError('UNAVAILABLE', 'Subagent steering is unavailable.')
      }
      attach(event)
      return sessionHost.steerSubagent(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_WrapUp]: (input, { event }) => {
      if (!sessionHost.wrapUpSubagent) {
        throw new IpcError('UNAVAILABLE', 'Subagent wrap-up is unavailable.')
      }
      attach(event)
      return sessionHost.wrapUpSubagent(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_Abort]: (input, { event }) => {
      if (!sessionHost.abortSubagent) {
        throw new IpcError('UNAVAILABLE', 'Subagent abort is unavailable.')
      }
      attach(event)
      return sessionHost.abortSubagent(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_Resume]: (input, { event }) => {
      if (!sessionHost.resumeSubagent) {
        throw new IpcError('UNAVAILABLE', 'Subagent resume is unavailable.')
      }
      attach(event)
      return sessionHost.resumeSubagent(input).then(redactAgentReport)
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
      return sessionHost.mergeSubagentWorktree(input).then(redactAgentReport)
    },
    [IpcChannel.Agents_DiscardWorktree]: (input, { event }) => {
      if (!sessionHost.discardSubagentWorktree) {
        throw new IpcError('UNAVAILABLE', 'Subagent worktree discard is unavailable.')
      }
      attach(event)
      return sessionHost.discardSubagentWorktree(input).then(redactAgentReport)
    }
  }
}

export { createAgentHandlers, ensureSubagentEventsAttached }
