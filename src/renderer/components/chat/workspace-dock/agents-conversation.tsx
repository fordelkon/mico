import {
  SUBAGENT_PREVIEW_CHARS,
  type SubagentEventRecord,
  type SubagentRunRecord
} from '@mico/protocol'
import type { SubagentDetailEntry } from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import * as React from 'react'
import type { ToolActivityPart } from '../conversation/agent-activity'
import { ChatMessage } from '../conversation/chat-message'
import { readInt } from '../conversation/tools/json-decode'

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

function AgentsConversation({
  run,
  detail,
  active
}: {
  run: SubagentRunRecord
  detail: SubagentDetailEntry | null
  active: boolean
}): React.JSX.Element {
  const transcript = detail?.transcript
  const history = React.useMemo(() => {
    const messages: MicoUIMessage[] = [
      { id: run.runId, role: 'user', parts: [{ type: 'text', text: run.task }] }
    ]
    for (const [index, part] of (transcript ?? []).entries()) {
      const id = `${run.runId}-reply-${messages.length}`
      if (part.kind === 'instruction') {
        messages.push({ id, role: 'user', parts: [{ type: 'text', text: part.text }] })
      } else {
        const previous = messages.at(-1)
        const block =
          part.kind === 'tool'
            ? toolMilestone(
                part.toolCallId ? `${run.runId}-tool-${part.toolCallId}` : `${id}-tool-${index}`,
                part.text,
                part.isError ? 'failed' : 'completed'
              )
            : { type: part.kind, text: part.text, state: 'done' as const }
        if (previous?.role === 'assistant') {
          previous.parts.push(block)
        } else {
          messages.push({
            id,
            role: 'assistant',
            metadata: { completionState: 'complete' },
            parts: [block]
          })
        }
      }
    }
    const tail = transcript?.at(-1)
    const summary = run.summary?.trim()
    const finalText = tail?.kind === 'text' ? tail.text.trim() : undefined
    // A spilled report's summary includes a short preview and an artifact pointer.
    const replayed =
      finalText === summary ||
      (run.artifactHandle &&
        finalText &&
        finalText.length > SUBAGENT_PREVIEW_CHARS &&
        summary?.startsWith(finalText.slice(0, SUBAGENT_PREVIEW_CHARS).trimEnd()))
    if (!active && summary && summary !== run.error && !replayed) {
      messages.push({
        id: `${run.runId}-summary`,
        role: 'assistant',
        metadata: { completionState: 'complete' },
        parts: [{ type: 'text', text: summary }]
      })
    }
    return messages
  }, [active, run.artifactHandle, run.error, run.runId, run.summary, run.task, transcript])

  const events = detail?.events
  const tools = React.useMemo(
    () => (active && events ? currentTools(run.runId, run.budget.stepsUsed, events) : []),
    [active, events, run.runId, run.budget.stepsUsed]
  )
  const deltas = detail?.deltas
  const text = [deltas?.text, deltas?.output].join('')
  const live: MicoUIMessage = { id: `${run.runId}-live`, role: 'assistant', parts: [] }
  if (deltas?.reasoning)
    live.parts.push({
      type: 'reasoning',
      text: deltas.reasoning,
      state: text || tools.length ? 'done' : 'streaming'
    })
  if (text) live.parts.push({ type: 'text', text, state: tools.length ? 'done' : 'streaming' })
  live.parts.push(...tools)
  const pendingLabel = detail?.thinking
    ? 'Thinking'
    : run.state === 'wrapping_up'
      ? 'Writing report'
      : undefined
  const tail = history.at(-1)
  const extendTail =
    active &&
    live.parts.length > 0 &&
    tail?.role === 'assistant' &&
    tail.parts.at(-1)?.type !== 'text'

  return (
    <section aria-label="Agent conversation" className="flex min-w-0 flex-col gap-3 wrap-anywhere">
      {history.map((message) => (
        <ChatMessage
          key={message.id}
          message={
            extendTail && message === tail
              ? { ...message, parts: [...message.parts, ...live.parts] }
              : message
          }
          isStreaming={extendTail && message === tail}
          showActions={!active && message === history.at(-1)}
        />
      ))}
      {active && !extendTail && (live.parts.length > 0 || pendingLabel) ? (
        <ChatMessage key={live.id} message={live} isStreaming pendingLabel={pendingLabel} />
      ) : null}
    </section>
  )
}

export { AgentsConversation }
