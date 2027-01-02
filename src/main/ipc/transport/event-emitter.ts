import { decodeToolOutputDeltaData, type TurnStreamEvent } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import { type EventChannel, eventSchema, type IpcEventPayload } from '@shared/ipc/contracts'
import type { SubagentDeltaFrame } from '@shared/ipc/schemas/agents'
import type { WebContents } from 'electron'
import * as z from 'zod'

type EventSender = Pick<WebContents, 'isDestroyed' | 'send'>

const CODE_MODE_CONSOLE_MAX_CHUNK_CHARS = 16 * 1024

function getObjectTag<T>(value: T): string {
  return Object.prototype.toString.call(value)
}

function isStringValue<T>(value: T): boolean {
  return getObjectTag(value) === '[object String]'
}

function isNonEmptyString<T>(value: T): boolean {
  // SAFETY: guarded by isStringValue check immediately before length access.
  return isStringValue(value) && (value as string).length > 0
}

function isPlainObject<T>(value: T): boolean {
  return getObjectTag(value) === '[object Object]'
}

function isValidProductionStreamingFrame<C extends EventChannel>(
  channel: C,
  payload: IpcEventPayload<C>
): boolean {
  if (!isPlainObject(payload)) return false
  if (channel === IpcChannel.Chat_TurnEvent) {
    // SAFETY: channel check and isPlainObject narrow payload to a TurnStreamEvent candidate object.
    const candidate = payload as Partial<TurnStreamEvent>
    if (!isNonEmptyString(candidate.requestId)) return false
    if (candidate.type === 'chunk') {
      const chunk = candidate.chunk
      if (!isPlainObject(chunk) || !chunk) return false
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
        return (
          isNonEmptyString(chunk.id) &&
          isStringValue(chunk.delta) &&
          chunk.providerMetadata === undefined
        )
      }
      if (chunk.type === 'data-tool-output-delta')
        return decodeToolOutputDeltaData(chunk.data) !== undefined
      return false
    }
    if (candidate.type === 'code-mode') {
      const ev = candidate.event
      if (!isPlainObject(ev) || !ev || ev.type !== 'console') return false
      return (
        isNonEmptyString(ev.toolCallId) &&
        Number.isInteger(ev.epoch) &&
        ev.epoch >= 0 &&
        (ev.stream === 'stdout' || ev.stream === 'stderr') &&
        isStringValue(ev.chunk) &&
        ev.chunk.length <= CODE_MODE_CONSOLE_MAX_CHUNK_CHARS &&
        Number.isFinite(ev.timestamp)
      )
    }
    return false
  }
  if (channel === IpcChannel.Agents_Event) {
    // SAFETY: channel check and isPlainObject narrow payload to a SubagentDeltaFrame candidate object.
    const candidate = payload as Partial<SubagentDeltaFrame>
    if (candidate.type !== 'subagent.delta') return false
    return (
      isNonEmptyString(candidate.sessionId) &&
      isNonEmptyString(candidate.subagentRunId) &&
      (candidate.toolCallId === undefined || isNonEmptyString(candidate.toolCallId)) &&
      (candidate.stream === 'text' ||
        candidate.stream === 'reasoning' ||
        candidate.stream === 'output' ||
        candidate.stream === 'stdout' ||
        candidate.stream === 'stderr' ||
        candidate.stream === 'preview') &&
      Number.isInteger(candidate.step) &&
      Number(candidate.step) >= 0 &&
      isStringValue(candidate.delta) &&
      Number.isFinite(candidate.timestamp)
    )
  }
  return false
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
  if (process.env.NODE_ENV === 'production' && isValidProductionStreamingFrame(channel, payload)) {
    sender.send(channel, payload)
    return true
  }
  const parsed = z.safeParse(eventSchema(channel), payload)
  if (!parsed.success) {
    console.error(`Refusing to send invalid IPC event payload for ${channel}.`, parsed.error)
    return false
  }
  sender.send(channel, parsed.data)
  return true
}

export type { EventSender }
export { CODE_MODE_CONSOLE_MAX_CHUNK_CHARS, sendIpcEvent }
