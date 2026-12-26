import type { SubagentRunRecord } from '@mico/protocol'
import type { SubagentDetailEntry } from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import { CheckIcon, CircleAlertIcon } from 'lucide-react'
import * as React from 'react'
import { ChatMessage } from '../conversation/chat-message'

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
    const messages: Array<
      MicoUIMessage | { id: string; role: 'tool'; toolName: string; failed: boolean }
    > = [{ id: run.runId, role: 'user', parts: [{ type: 'text', text: run.task }] }]
    for (const part of transcript ?? []) {
      const id = `${run.runId}-reply-${messages.length}`
      if (part.kind === 'instruction') {
        messages.push({ id, role: 'user', parts: [{ type: 'text', text: part.text }] })
      } else if (part.kind === 'tool') {
        messages.push({ id, role: 'tool', toolName: part.text, failed: Boolean(part.isError) })
      } else {
        const previous = messages.at(-1)
        const block = { type: part.kind, text: part.text, state: 'done' as const }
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
    if (
      !active &&
      run.summary &&
      run.summary !== run.error &&
      transcript?.at(-1)?.kind !== 'text'
    ) {
      messages.push({
        id: `${run.runId}-summary`,
        role: 'assistant',
        metadata: { completionState: 'complete' },
        parts: [{ type: 'text', text: run.summary }]
      })
    }
    return messages
  }, [active, run.error, run.runId, run.summary, run.task, transcript])

  const deltas = detail?.deltas
  const text = [deltas?.text, deltas?.output].join('')
  const live: MicoUIMessage = { id: `${run.runId}-live`, role: 'assistant', parts: [] }
  if (deltas?.reasoning)
    live.parts.push({
      type: 'reasoning',
      text: deltas.reasoning,
      state: text ? 'done' : 'streaming'
    })
  if (text) live.parts.push({ type: 'text', text, state: 'streaming' })

  return (
    <section aria-label="Agent conversation" className="flex min-w-0 flex-col gap-3 wrap-anywhere">
      {history.map((message) => {
        if (message.role === 'tool') {
          const { failed } = message
          return (
            <div key={message.id} className="flex items-center gap-2 text-xs text-text-secondary">
              {failed ? (
                <CircleAlertIcon aria-hidden="true" className="size-3.5 text-destructive" />
              ) : (
                <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
              )}
              {message.toolName}
              <span className="text-text-tertiary">{failed ? 'Failed' : 'Completed'}</span>
            </div>
          )
        }
        return (
          <ChatMessage
            key={message.id}
            message={message}
            isStreaming={false}
            showActions={!active && message === history.at(-1)}
          />
        )
      })}
      {active && live.parts.length > 0 ? <ChatMessage message={live} isStreaming /> : null}
    </section>
  )
}

export { AgentsConversation }
