import {
  SUBAGENT_PREVIEW_CHARS,
  type SubagentEventRecord,
  type SubagentRunRecord
} from '@mico/protocol'
import type { SubagentDetailEntry } from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import * as React from 'react'
import { TranscriptSkeleton } from '../chat-status-rows'
import { currentTools, toolMilestone } from '../subagent-tools'

const ChatMessageList = React.lazy(async () => {
  const module = await import('../conversation/chat-message-list')
  return { default: module.ChatMessageList }
})

type AgentMessage = MicoUIMessage & { label?: string }

// A worker's saved transcript contains tool names only. The event stream is
// the source of public messages, including sends still awaiting a checkpoint.
function agentExchanges(events: readonly SubagentEventRecord[]) {
  const messages = new Map<string, AgentMessage>()
  const byTool = new Map<string, string>()
  const byText = new Map<string, string[]>()
  const milestones: SubagentEventRecord[] = []
  let legacyCall: string | undefined
  for (const event of events) {
    if (event.kind === 'tool_call' && event.toolName === 'MessageParent') {
      legacyCall = event.payload?.phase === 'start' ? event.toolCallId : undefined
    }
    const incoming = event.kind === 'message_sent'
    const toParent =
      event.kind === 'progress' &&
      (event.payload?.source === 'MessageParent' || (legacyCall && !event.payload && !event.state))
    if (!event.message || (!incoming && !toParent)) {
      milestones.push(event)
      continue
    }
    if (incoming) {
      const ids = byText.get(event.message) ?? []
      ids.push(event.id)
      byText.set(event.message, ids)
    } else {
      const callId = event.toolCallId ?? legacyCall
      if (callId) byTool.set(callId, event.id)
    }
    messages.set(event.id, {
      id: event.id,
      role: incoming ? 'user' : 'assistant',
      label: incoming ? 'Instruction' : 'To parent',
      metadata: { completionState: 'complete' },
      parts: [{ type: 'text', text: event.message }]
    })
  }
  return { messages, byText, byTool, milestones }
}

function AgentsConversation({
  run,
  detail,
  active,
  exchanges,
  children,
  scrollToEndRef
}: {
  run: SubagentRunRecord
  detail: SubagentDetailEntry | null
  active: boolean
  exchanges: ReturnType<typeof agentExchanges>
  children: React.ReactNode
  scrollToEndRef: React.Ref<() => void>
}): React.JSX.Element {
  const transcript = detail?.transcript
  const events = detail?.events
  const history = React.useMemo(() => {
    const messages: AgentMessage[] = [
      { id: run.runId, role: 'user', parts: [{ type: 'text', text: run.task }] }
    ]
    const pending = new Map(exchanges.messages)
    const sentCounts = new Map<string, number>()
    for (const [index, part] of (transcript ?? []).entries()) {
      const id = `${run.runId}-reply-${messages.length}`
      if (part.kind === 'instruction') {
        const occurrence = sentCounts.get(part.text) ?? 0
        const eventId = exchanges.byText.get(part.text)?.[occurrence]
        sentCounts.set(part.text, occurrence + 1)
        if (eventId) pending.delete(eventId)
        messages.push({
          id: eventId ?? id,
          role: 'user',
          label: 'Instruction',
          parts: [{ type: 'text', text: part.text }]
        })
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
        if (previous?.role === 'assistant' && !previous.label) {
          previous.parts.push(block)
        } else {
          messages.push({
            id,
            role: 'assistant',
            metadata: { completionState: 'complete' },
            parts: [block]
          })
        }
        const updateId =
          part.kind === 'tool' && part.toolCallId && exchanges.byTool.get(part.toolCallId)
        const update = updateId && pending.get(updateId)
        if (update) {
          messages.push(update)
          pending.delete(update.id)
        }
      }
    }
    messages.push(...pending.values())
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
  }, [
    active,
    exchanges,
    run.artifactHandle,
    run.error,
    run.runId,
    run.summary,
    run.task,
    transcript
  ])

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
      : run.state === 'waiting_approval'
        ? 'Waiting for your approval'
        : run.state === 'queued'
          ? 'Queued'
          : 'Working'
  const tail = history.at(-1)
  const extendTail =
    active &&
    live.parts.length > 0 &&
    tail?.role === 'assistant' &&
    tail.parts.at(-1)?.type !== 'text'

  const messages = !active
    ? history
    : extendTail
      ? [...history.slice(0, -1), { ...tail, parts: [...tail.parts, ...live.parts] }]
      : [...history, live]
  return (
    <React.Suspense fallback={<TranscriptSkeleton />}>
      <section
        aria-label="Agent conversation"
        className="flex min-h-0 min-w-0 flex-1 wrap-anywhere"
      >
        <ChatMessageList
          conversationId={run.sessionId}
          isResponding={active}
          messages={messages}
          pendingLabel={pendingLabel}
          scrollToEndRef={scrollToEndRef}
          status={children}
        />
      </section>
    </React.Suspense>
  )
}

export { agentExchanges, AgentsConversation }
