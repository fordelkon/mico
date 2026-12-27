import type { SubagentEventRecord } from '@mico/protocol'
import type { ToolActivityPart } from './conversation/agent-activity'
import { readInt } from './conversation/tools/json-decode'

function isParentQuestion(event: SubagentEventRecord): boolean {
  return (
    event.kind === 'progress' &&
    event.payload?.source === 'MessageParent' &&
    event.payload.waitForReply === true
  )
}

// Replies can race a newer question. Only the matching event ID closes it.
function pendingParentQuestion(events: readonly SubagentEventRecord[] | undefined) {
  if (!events) return
  const latest = events.findLast(
    (event) =>
      isParentQuestion(event) ||
      event.kind === 'completed' ||
      event.kind === 'failed' ||
      event.kind === 'aborted'
  )
  if (!latest?.message || !isParentQuestion(latest)) return
  if (events.some((event) => event.kind === 'message_sent' && event.payload?.replyTo === latest.id))
    return
  return latest
}

function toolMilestone(
  toolCallId: string,
  toolName: string,
  state: 'running' | 'failed' | 'completed'
): ToolActivityPart {
  const tool = {
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    input: undefined,
    statusOnly: true
  } as const
  if (state === 'running') return { ...tool, state: 'input-available' }
  if (state === 'failed') return { ...tool, state: 'output-error', errorText: 'Tool failed.' }
  return { ...tool, state: 'output-available', output: undefined }
}

// Each checkpoint replaces the previous step's events with saved transcript parts.
// Keep start order when parallel calls finish out of order.
function currentTools(
  runId: string,
  stepsUsed: number,
  events: readonly SubagentEventRecord[]
): ToolActivityPart[] {
  const tools = new Map<string, ToolActivityPart>()
  // A resumed run reuses its ID and starts counting work steps again.
  const start = events.findLastIndex(
    (event) =>
      (event.kind === 'state_changed' && event.state === 'running') ||
      event.kind === 'completed' ||
      event.kind === 'aborted' ||
      event.kind === 'failed'
  )
  for (const event of events.slice(start + 1)) {
    const { toolCallId, toolName, payload } = event
    if (
      event.kind !== 'tool_call' ||
      !toolCallId ||
      !toolName ||
      (payload?.phase !== 'start' && payload?.phase !== 'end') ||
      readInt(payload.step, { min: stepsUsed + 1 }) === undefined
    )
      continue
    const state =
      payload.phase === 'start' ? 'running' : payload.isError === true ? 'failed' : 'completed'
    tools.set(toolCallId, toolMilestone(`${runId}-tool-${toolCallId}`, toolName, state))
  }
  return [...tools.values()]
}

export { currentTools, isParentQuestion, pendingParentQuestion, toolMilestone }
