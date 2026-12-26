import { desktopApi } from '@renderer/api'
import { type ChatResponseState, isActiveChatResponse } from '@renderer/types/chat'
import * as React from 'react'

// A conversation's response in any state other than idle: the map only holds
// conversations with something to show, and removal settles the response.
type ChatResponseUpdate = Exclude<ChatResponseState, { status: 'idle' }>

type ChatCompactionState =
  | { status: 'pending'; requestId: string; error?: string }
  | { status: 'accepted' }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string }

type ChatCompactionsStore = {
  states: ReadonlyMap<string, ChatCompactionState>
  compactingConversationIds: ReadonlySet<string>
  startCompaction: (conversationId: string) => Promise<void>
  cancelCompaction: (conversationId: string) => Promise<void>
}

type ConversationActivity<T> = {
  states: ReadonlyMap<string, T>
  activeIds: ReadonlySet<string>
  get: (id: string) => T | undefined
  publish: (id: string, state: T | undefined) => void
}

// Actions must see changes before React commits. Keep the sidebar's set stable
// while a request changes phase without changing whether it is active.
function useConversationActivity<T>(isActive: (state: T) => boolean): ConversationActivity<T> {
  const latest = React.useRef(new Map<string, T>())
  const [states, setStates] = React.useState<ReadonlyMap<string, T>>(() => new Map())
  const [activeIds, setActiveIds] = React.useState<ReadonlySet<string>>(() => new Set())
  const get = React.useCallback((id: string) => latest.current.get(id), [])
  const publish = React.useCallback(
    (id: string, state: T | undefined): void => {
      if (state === undefined) {
        if (!latest.current.delete(id)) return
      } else {
        latest.current.set(id, state)
      }
      setStates(new Map(latest.current))
      const active = state !== undefined && isActive(state)
      setActiveIds((current) => {
        if (current.has(id) === active) return current
        const next = new Set(current)
        if (active) next.add(id)
        else next.delete(id)
        return next
      })
    },
    [isActive]
  )

  return { states, activeIds, get, publish }
}

function isPending(state: ChatCompactionState): boolean {
  return state.status === 'pending'
}

function useChatActivity(isClosing: (id: string) => boolean) {
  const {
    states: responses,
    activeIds: respondingConversationIds,
    get: getResponse,
    publish: publishResponse
  } = useConversationActivity<ChatResponseUpdate>(isActiveChatResponse)
  const onResponseState = React.useCallback(
    (next: ChatResponseUpdate) => publishResponse(next.conversationId, next),
    [publishResponse]
  )
  const onResponseSettled = React.useCallback(
    (id: string) => publishResponse(id, undefined),
    [publishResponse]
  )

  const {
    states: compactionStates,
    activeIds: compactingConversationIds,
    get: getCompaction,
    publish: publishCompaction
  } = useConversationActivity(isPending)
  const isCompacting = React.useCallback(
    (id: string) => getCompaction(id)?.status === 'pending',
    [getCompaction]
  )
  const clearCompaction = React.useCallback(
    (id: string) => publishCompaction(id, undefined),
    [publishCompaction]
  )
  const startCompaction = React.useCallback(
    async (id: string): Promise<void> => {
      const response = getResponse(id)
      if (isCompacting(id) || isClosing(id) || (response && isActiveChatResponse(response))) return
      const requestId = crypto.randomUUID()
      publishCompaction(id, { status: 'pending', requestId })
      let result: ChatCompactionState
      try {
        const outcome = await desktopApi.sessions.compact({ sessionId: id, requestId })
        result =
          outcome.status === 'failed'
            ? { status: 'failed', message: outcome.message }
            : { status: outcome.status }
      } catch (error) {
        result = {
          status: 'failed',
          message:
            error instanceof Error
              ? `Could not summarize this conversation. ${error.message} Your messages remain intact. Use /compact to try again.`
              : 'Could not summarize this conversation. Your messages remain intact. Use /compact to try again.'
        }
      }
      const current = getCompaction(id)
      if (current?.status === 'pending' && current.requestId === requestId)
        publishCompaction(id, result)
    },
    [getCompaction, getResponse, isClosing, isCompacting, publishCompaction]
  )
  const cancelCompaction = React.useCallback(
    async (id: string): Promise<void> => {
      const current = getCompaction(id)
      if (current?.status !== 'pending') return
      try {
        await desktopApi.sessions.cancelCompact({ sessionId: id, requestId: current.requestId })
        // The compact result owns terminal state: cancellation may race durable acceptance.
      } catch {
        const latest = getCompaction(id)
        if (latest?.status !== 'pending' || latest.requestId !== current.requestId) return
        publishCompaction(id, {
          ...latest,
          error:
            'Could not confirm summary cancellation. Try Cancel summary again or wait for the summary to finish.'
        })
      }
    },
    [getCompaction, publishCompaction]
  )

  const compactions = React.useMemo<ChatCompactionsStore>(
    () => ({
      states: compactionStates,
      compactingConversationIds,
      startCompaction,
      cancelCompaction
    }),
    [compactionStates, compactingConversationIds, startCompaction, cancelCompaction]
  )

  return {
    responses,
    respondingConversationIds,
    getResponse,
    onResponseState,
    onResponseSettled,
    compactions,
    isCompacting,
    clearCompaction
  }
}

export {
  type ChatCompactionState,
  type ChatCompactionsStore,
  type ChatResponseUpdate,
  useChatActivity
}
