import { redactSecrets } from '@mico/coding-agent/sandbox'
import type {
  JsonObject,
  SubagentEventRecord,
  SubagentRunRecord,
  SubagentStreamEvent
} from '@mico/protocol'
import type { SubagentDeltaFrame, SubagentIpcEvent } from '@shared/ipc/schemas/agents'
import * as z from 'zod'

const MAX_TRACKED_RUN_STEPS = 512
const REDACTABLE_PAYLOAD_KEYS = ['target', 'summary', 'errorLine', 'command'] as const
const NonEmptyStringSchema = z.string().min(1)
const JsonObjectSchema = z.record(z.string(), z.json())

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

function redactSubagentDelta(delta: string): string {
  return delta ? redactSecrets(delta).text : ''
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

export { redactAgentReport, redactMilestone, redactSubagentDelta, toSubagentIpcEvent }
