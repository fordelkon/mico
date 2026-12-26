import type { TurnStreamEvent } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import { type EventChannel, eventSchema, type IpcEventPayload } from '@shared/ipc/contracts'
import type { UIMessageChunk } from 'ai'
import type { WebContents } from 'electron'
import * as z from 'zod'

type EventSender = Pick<WebContents, 'isDestroyed' | 'send'>

const DEFAULT_TURN_COALESCE_WINDOW_MS = 16
const DEFAULT_TURN_COALESCE_MAX_CHARS = 2_048

type CoalesceableDeltaChunk =
  | Extract<UIMessageChunk, { type: 'text-delta' }>
  | Extract<UIMessageChunk, { type: 'reasoning-delta' }>

type CoalesceableTurnEvent = {
  type: 'chunk'
  requestId: string
  chunk: CoalesceableDeltaChunk
}

type CoalescedTurnEventOptions = {
  sessionId?: string
  windowMs?: number
  maxChars?: number
}

type CoalescedTurnEventSender = {
  emit: (event: TurnStreamEvent) => void
  flush: () => void
  dispose: () => void
}

type PendingTurnDelta = {
  sessionId: string | undefined
  requestId: string
  chunk: CoalesceableDeltaChunk
}

/**
 * Validates and sends one main->renderer push event through its shared contract.
 * Ignores destroyed senders and drops malformed payloads rather than throwing into
 * native Electron event listeners.
 */
function sendIpcEvent<C extends EventChannel>(
  sender: EventSender,
  channel: C,
  payload: NoInfer<IpcEventPayload<C>>
): boolean {
  if (sender.isDestroyed()) return false
  const parsed = z.safeParse(eventSchema(channel), payload)
  if (!parsed.success) {
    console.error(`Refusing to send invalid IPC event payload for ${channel}.`, parsed.error)
    return false
  }
  sender.send(channel, parsed.data)
  return true
}

function isCoalesceableTurnEvent(event: TurnStreamEvent): event is CoalesceableTurnEvent {
  if (event.type !== 'chunk') return false
  const { chunk } = event
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return false
  return chunk.providerMetadata === undefined
}

function matchesPendingDelta(
  pending: PendingTurnDelta,
  sessionId: string | undefined,
  event: CoalesceableTurnEvent
): boolean {
  return (
    pending.sessionId === sessionId &&
    pending.requestId === event.requestId &&
    pending.chunk.type === event.chunk.type &&
    pending.chunk.id === event.chunk.id
  )
}

/**
 * Coalesces consecutive high-frequency text and reasoning delta chunks for the
 * same `(sessionId, requestId, chunk.type, chunk.id)` within a 16ms window or
 * 2,048-character cap. Any non-matching, structural, tool, approval, status,
 * context-measurement, steering, or terminal event flushes buffered text first
 * so stream ordering stays exact.
 */
function createCoalescedTurnEventSender(
  sender: EventSender,
  sendFn: (event: TurnStreamEvent) => void = (event) => {
    sendIpcEvent(sender, IpcChannel.Chat_TurnEvent, event)
  },
  options: CoalescedTurnEventOptions = {}
): CoalescedTurnEventSender {
  const sessionId = options.sessionId
  const windowMs = options.windowMs ?? DEFAULT_TURN_COALESCE_WINDOW_MS
  const maxChars = options.maxChars ?? DEFAULT_TURN_COALESCE_MAX_CHARS

  let pending: PendingTurnDelta | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const clearPending = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    pending = undefined
  }

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!pending) return
    const next = pending
    pending = undefined
    if (disposed || sender.isDestroyed()) return
    sendFn({
      type: 'chunk',
      requestId: next.requestId,
      chunk: next.chunk
    })
  }

  const dispose = (): void => {
    disposed = true
    clearPending()
  }

  const emit = (event: TurnStreamEvent): void => {
    if (disposed || sender.isDestroyed()) {
      clearPending()
      return
    }

    if (!isCoalesceableTurnEvent(event)) {
      flush()
      if (disposed || sender.isDestroyed()) return
      sendFn(event)
      return
    }

    if (pending && !matchesPendingDelta(pending, sessionId, event)) {
      flush()
      if (disposed || sender.isDestroyed()) return
    }

    if (pending) {
      pending = {
        ...pending,
        chunk: {
          ...pending.chunk,
          delta: pending.chunk.delta + event.chunk.delta
        }
      }
    } else {
      pending = {
        sessionId,
        requestId: event.requestId,
        chunk: { ...event.chunk }
      }
    }

    if (pending.chunk.delta.length >= maxChars || windowMs <= 0) {
      flush()
      return
    }

    if (timer === undefined) {
      timer = setTimeout(flush, windowMs)
    }
  }

  return { emit, flush, dispose }
}

export {
  createCoalescedTurnEventSender,
  DEFAULT_TURN_COALESCE_MAX_CHARS,
  DEFAULT_TURN_COALESCE_WINDOW_MS,
  sendIpcEvent
}
export type { CoalescedTurnEventOptions, CoalescedTurnEventSender, EventSender }
