import {
  SUBAGENT_PREVIEW_CHARS,
  type SubagentEventRecord,
  type SubagentRunRecord
} from '@mico/protocol'
import {
  type SubagentDetailDeltas,
  type SubagentDetailEntry,
  type SubagentDetailMeta,
  type SubagentLiveActivity,
  useSubagentDeltas,
  useSubagentLiveActivity
} from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import * as React from 'react'
import { TranscriptSkeleton } from '../chat-status-rows'
import { readString } from '../conversation/tools/json-decode'
import { currentTools, isParentQuestion, transcriptToolPart } from '../subagent-tools'

const STREAMING_DELTA_THROTTLE_MS = 50

const ChatMessageList = React.lazy(async () => {
  const module = await import('../conversation/chat-message-list')
  return { default: module.ChatMessageList }
})

type AgentMessage = MicoUIMessage & { label?: string }

type KeyedSnapshot<T> = {
  readonly key: string
  readonly value: T
}

function createThrottledChannel<T>(initial: KeyedSnapshot<T>) {
  let snapshot = initial
  let pending = initial
  let hasPending = false
  let lastCommitAt: number | null = null
  let timer: number | null = null
  const listeners = new Set<() => void>()

  const emit = (): void => {
    for (const listener of listeners) listener()
  }

  const clearTimer = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
  }

  const commit = (next: KeyedSnapshot<T>, resetClock: boolean): void => {
    hasPending = false
    lastCommitAt = resetClock ? null : Date.now()
    if (Object.is(snapshot.key, next.key) && Object.is(snapshot.value, next.value)) return
    snapshot = next
    emit()
  }

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) clearTimer()
    }
  }

  const getSnapshot = (): KeyedSnapshot<T> => snapshot

  const push = (
    next: KeyedSnapshot<T>,
    intervalMs: number,
    immediate: boolean,
    resetClock: boolean
  ): void => {
    if (Object.is(snapshot.key, next.key) && Object.is(snapshot.value, next.value) && !hasPending) {
      if (resetClock) lastCommitAt = null
      return
    }
    pending = next
    if (immediate || intervalMs <= 0) {
      clearTimer()
      commit(next, resetClock)
      return
    }
    const now = Date.now()
    const remaining = lastCommitAt === null ? 0 : intervalMs - (now - lastCommitAt)
    if (remaining <= 0) {
      clearTimer()
      commit(next, false)
      return
    }
    hasPending = true
    if (timer === null) {
      timer = window.setTimeout(() => {
        timer = null
        if (hasPending) commit(pending, false)
      }, remaining)
    }
  }

  const dispose = (): void => {
    clearTimer()
    hasPending = false
  }

  return { subscribe, getSnapshot, push, dispose }
}

/** Leading + trailing throttle matching main chat's 50ms Markdown streaming cadence. */
function useThrottledValue<T>(
  value: T,
  intervalMs: number,
  options: { readonly enabled: boolean; readonly resetKey: string }
): T {
  const { enabled, resetKey } = options
  const [channel] = React.useState(() => createThrottledChannel({ key: resetKey, value }))
  const lastResetKeyRef = React.useRef(resetKey)

  React.useEffect(() => {
    const resetChanged = lastResetKeyRef.current !== resetKey
    lastResetKeyRef.current = resetKey
    channel.push({ key: resetKey, value }, intervalMs, !enabled || resetChanged, resetChanged)
  }, [channel, enabled, intervalMs, resetKey, value])

  React.useEffect(() => () => channel.dispose(), [channel])

  const committed = React.useSyncExternalStore(channel.subscribe, channel.getSnapshot)
  return !enabled || committed.key !== resetKey ? value : committed.value
}

function getPendingLabel(
  run: SubagentRunRecord,
  detail: SubagentDetailMeta | SubagentDetailEntry | null,
  liveActivity: SubagentLiveActivity
): string {
  const activity = detail && 'liveActivity' in detail ? detail.liveActivity : liveActivity
  switch (activity.phase) {
    case 'retrying':
      return activity.headline ?? 'Retrying model request'
    case 'compacting':
      return 'Compacting context'
    case 'preparing_worktree':
      return 'Preparing isolated worktree'
    case 'stagger_wait':
      return 'Waiting for shared cache warmup'
    case 'verifying_merge':
      return activity.headline ?? 'Verifying changes'
    case 'thinking':
      return 'Thinking'
    default:
      break
  }
  if (detail?.thinking) return 'Thinking'
  if (run.state === 'wrapping_up') return 'Writing report'
  if (run.state === 'waiting_approval') return 'Waiting for your approval'
  if (run.state === 'queued') return 'Queued'
  return activity.headline ?? 'Working'
}

const exchangeMessageCache = new WeakMap<SubagentEventRecord, AgentMessage>()

function getCachedExchangeMessage(
  event: SubagentEventRecord,
  incoming: boolean,
  label: string,
  text: string
): AgentMessage {
  const cached = exchangeMessageCache.get(event)
  if (cached) return cached
  const created: AgentMessage = {
    id: event.id,
    role: incoming ? 'user' : 'assistant',
    label,
    metadata: { completionState: 'complete' },
    parts: [{ type: 'text', text }]
  }
  exchangeMessageCache.set(event, created)
  return created
}

function areAgentMessagesEquivalent(left: AgentMessage, right: AgentMessage): boolean {
  if (left === right) return true
  if (
    left.id !== right.id ||
    left.role !== right.role ||
    left.label !== right.label ||
    left.parts.length !== right.parts.length
  ) {
    return false
  }
  for (let index = 0; index < left.parts.length; index += 1) {
    const a = left.parts[index]
    const b = right.parts[index]
    if (a.type !== b.type) return false
    if (a.type === 'text' && b.type === 'text') {
      if (a.text !== b.text || a.state !== b.state) return false
    } else if (a.type === 'reasoning' && b.type === 'reasoning') {
      if (a.text !== b.text || a.state !== b.state) return false
    } else if (a.type === 'dynamic-tool' && b.type === 'dynamic-tool') {
      if (a.toolCallId !== b.toolCallId || a.toolName !== b.toolName || a.state !== b.state) {
        return false
      }
      if ('output' in a && 'output' in b && a.output !== b.output) return false
      if ('errorText' in a && 'errorText' in b && a.errorText !== b.errorText) return false
    } else {
      return false
    }
  }
  return true
}

const MAX_HISTORY_CACHE_RUNS = 32
const historyCacheByRunId = new Map<string, readonly AgentMessage[]>()

function stabilizeAgentHistory(runId: string, messages: AgentMessage[]): readonly AgentMessage[] {
  const prevHistory = historyCacheByRunId.get(runId)
  let result: readonly AgentMessage[] = messages
  if (prevHistory) {
    let allUnchanged = prevHistory.length === messages.length
    const stabilized = messages.map((candidate, index) => {
      const prev = prevHistory[index]
      if (prev && areAgentMessagesEquivalent(prev, candidate)) {
        return prev
      }
      allUnchanged = false
      return candidate
    })
    result = allUnchanged ? prevHistory : stabilized
  }
  historyCacheByRunId.delete(runId)
  historyCacheByRunId.set(runId, result)
  if (historyCacheByRunId.size > MAX_HISTORY_CACHE_RUNS) {
    const oldestKey = historyCacheByRunId.keys().next().value
    if (oldestKey !== undefined) {
      historyCacheByRunId.delete(oldestKey)
    }
  }
  return result
}

// A worker's saved transcript contains tool names and bounded tool previews. The event stream is
// the source of public messages, including sends still awaiting a checkpoint.
function agentExchanges(events: readonly SubagentEventRecord[]) {
  const messages = new Map<string, AgentMessage>()
  const byTool = new Map<string, string[]>()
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
    const index = incoming ? byText : byTool
    const key = incoming ? event.message : (event.toolCallId ?? legacyCall)
    if (key) {
      const ids = index.get(key) ?? []
      ids.push(event.id)
      index.set(key, ids)
    }
    const label = incoming
      ? readString(event.payload?.replyTo, { min: 1 })
        ? 'Reply'
        : 'Instruction'
      : isParentQuestion(event)
        ? 'Question for parent'
        : 'To parent'
    messages.set(event.id, getCachedExchangeMessage(event, incoming, label, event.message))
  }
  return { messages, byText, byTool, milestones }
}

const AgentsConversation = React.memo(function AgentsConversation({
  run,
  detail,
  active,
  exchanges,
  children,
  scrollToEndRef
}: {
  run: SubagentRunRecord
  detail: SubagentDetailMeta | SubagentDetailEntry | null
  active: boolean
  exchanges: ReturnType<typeof agentExchanges>
  children: React.ReactNode
  scrollToEndRef: React.Ref<() => void>
}): React.JSX.Element {
  const transcript = detail?.transcript
  const events = detail?.events
  // While waiting, the question itself is the last message and can be copied.
  const streaming = active && run.state !== 'waiting_parent'
  const storeDeltas = useSubagentDeltas(run.sessionId, streaming ? run.runId : null)
  const liveActivity = useSubagentLiveActivity(run.sessionId, run.runId)
  const inlineDeltas = detail && 'deltas' in detail ? detail.deltas : undefined
  const rawDeltas: SubagentDetailDeltas =
    inlineDeltas && inlineDeltas.updatedAt > storeDeltas.updatedAt ? inlineDeltas : storeDeltas
  const deltas = useThrottledValue(rawDeltas, STREAMING_DELTA_THROTTLE_MS, {
    enabled: streaming,
    resetKey: run.runId
  })
  const liveToolDeltas = deltas.byToolCallId

  const transcriptToolCallIds = React.useMemo(() => {
    const ids = new Set<string>()
    if (!transcript) return ids
    for (const part of transcript) {
      if (part.kind === 'tool' && part.toolCallId) {
        ids.add(part.toolCallId)
      }
    }
    return ids
  }, [transcript])

  const history = React.useMemo(() => {
    const messages: AgentMessage[] = [
      { id: run.runId, role: 'user', parts: [{ type: 'text', text: run.task }] }
    ]
    const pending = new Map(exchanges.messages)
    // Text and tool call IDs can both repeat across worker steps.
    const consume = (ids?: readonly string[]) => {
      const id = ids?.find((candidate) => pending.has(candidate))
      if (!id) return
      const message = pending.get(id)
      pending.delete(id)
      return message
    }
    for (const [index, part] of (transcript ?? []).entries()) {
      const id = `${run.runId}-reply-${messages.length}`
      if (part.kind === 'instruction') {
        const sent = consume(exchanges.byText.get(part.text))
        messages.push(
          sent ?? {
            id,
            role: 'user',
            label: 'Instruction',
            parts: [{ type: 'text', text: part.text }]
          }
        )
      } else {
        const update =
          part.kind === 'tool' && part.toolCallId && consume(exchanges.byTool.get(part.toolCallId))
        if (update) {
          messages.push(update)
          continue
        }
        const previous = messages.at(-1)
        const block =
          part.kind === 'tool'
            ? transcriptToolPart(run.runId, part, index)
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
      }
    }
    messages.push(...pending.values())
    const tail = transcript?.at(-1)
    const summary = run.summary?.trim()
    const settledFallback = detail?.settledDeltasFallback?.trim()
    const finalText = tail?.kind === 'text' ? tail.text.trim() : undefined
    // A spilled report's summary includes a short preview and an artifact pointer.
    const replayed =
      finalText === summary ||
      (run.artifactHandle &&
        finalText &&
        finalText.length > SUBAGENT_PREVIEW_CHARS &&
        summary?.startsWith(finalText.slice(0, SUBAGENT_PREVIEW_CHARS).trimEnd()))
    const preferSettledFallback =
      !active &&
      !transcript?.length &&
      Boolean(settledFallback) &&
      (!summary ||
        Boolean(run.artifactHandle) ||
        (settledFallback !== undefined && settledFallback.length > summary.length))
    const settledText = preferSettledFallback
      ? settledFallback
      : !active && summary && summary !== run.error && !replayed
        ? summary
        : undefined
    if (settledText && settledText !== run.error) {
      messages.push({
        id: `${run.runId}-reply-${messages.length}`,
        role: 'assistant',
        metadata: { completionState: 'complete' },
        parts: [{ type: 'text', text: settledText }]
      })
    }
    return stabilizeAgentHistory(run.runId, messages)
  }, [
    active,
    detail?.settledDeltasFallback,
    exchanges,
    run.artifactHandle,
    run.error,
    run.runId,
    run.summary,
    run.task,
    transcript
  ])

  const tools = React.useMemo(
    () =>
      streaming && events
        ? currentTools(run.runId, run.budget.stepsUsed, events, {
            hydratedStepsUsed: detail?.hydratedStepsUsed,
            transcriptToolCallIds,
            liveToolDeltas
          }).filter((tool) => tool.toolName !== 'MessageParent' || tool.state === 'output-error')
        : [],
    [
      streaming,
      events,
      run.runId,
      run.budget.stepsUsed,
      detail?.hydratedStepsUsed,
      transcriptToolCallIds,
      liveToolDeltas
    ]
  )
  const text = [deltas.text, deltas.output].join('')
  // Match the reply slot ID used once transcript parts hydrate so step checkpoints never remount the tail message.
  const live: MicoUIMessage = {
    id: `${run.runId}-reply-${history.length}`,
    role: 'assistant',
    parts: []
  }
  if (deltas.reasoning)
    live.parts.push({
      type: 'reasoning',
      text: deltas.reasoning,
      state: text || tools.length ? 'done' : 'streaming'
    })
  if (text) live.parts.push({ type: 'text', text, state: tools.length ? 'done' : 'streaming' })
  live.parts.push(...tools)
  const pendingLabel = getPendingLabel(run, detail, liveActivity)
  const tail = history.at(-1)
  const extendTail =
    streaming &&
    live.parts.length > 0 &&
    tail?.role === 'assistant' &&
    !tail.label &&
    tail.parts.at(-1)?.type !== 'text'

  const messages = !streaming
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
          isResponding={streaming}
          messages={messages}
          pendingLabel={pendingLabel}
          scrollToEndRef={scrollToEndRef}
          status={children}
        />
      </section>
    </React.Suspense>
  )
})

export { AgentsConversation, agentExchanges }
