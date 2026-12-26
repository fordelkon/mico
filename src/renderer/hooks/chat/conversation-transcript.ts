import { Chat, useChat } from '@ai-sdk/react'
import type { ChatMessage, SteeringReceipt } from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import type { MicoUIMessage } from '@renderer/types/chat'
import * as React from 'react'
import type { PendingApprovalStore, PendingApprovalsView } from './pending-approvals'
import type { TurnSteering, SteeringView } from './turn-steering'

const transcriptSourceBrand: unique symbol = Symbol('ConversationTranscriptSource')

type ConversationTranscriptSource = {
  readonly conversationId: string
  readonly [transcriptSourceBrand]: true
}

type TranscriptReaders = {
  chat: Chat<MicoUIMessage>
  steering: Pick<TurnSteering, 'subscribe' | 'getSnapshot'>
  approvals: Pick<PendingApprovalStore, 'subscribe' | 'getSnapshot'>
}

const transcriptChats = new WeakMap<ConversationTranscriptSource, TranscriptReaders>()

function createTranscriptSource(readers: TranscriptReaders): ConversationTranscriptSource {
  const source: ConversationTranscriptSource = {
    conversationId: readers.chat.id,
    [transcriptSourceBrand]: true
  }
  transcriptChats.set(source, readers)
  return source
}

const subscribeToNothing = (): (() => void) => () => {}
const noSteering = (): undefined => undefined
const emptyPendingApprovals: PendingApprovalsView = {
  pending: [],
  respond: (response) => desktopApi.chat.respondToPermission(response)
}
const noPendingApprovals = (): PendingApprovalsView => emptyPendingApprovals

function useTurnSteering(source?: ConversationTranscriptSource): SteeringView | undefined {
  const steering = source ? transcriptChats.get(source)?.steering : undefined
  return React.useSyncExternalStore(
    steering?.subscribe ?? subscribeToNothing,
    steering?.getSnapshot ?? noSteering
  )
}

function usePendingApprovals(source: ConversationTranscriptSource | null): PendingApprovalsView {
  const approvals = source ? transcriptChats.get(source)?.approvals : undefined
  return React.useSyncExternalStore(
    approvals?.subscribe ?? subscribeToNothing,
    approvals?.getSnapshot ?? noPendingApprovals
  )
}

const emptyTranscriptChat = new Chat<MicoUIMessage>({ id: 'empty-transcript', messages: [] })

type ConversationTranscript = { messages: readonly MicoUIMessage[] }

/** Each reader retains the SDK's independent message subscription and throttle. */
function useConversationTranscript(
  source: ConversationTranscriptSource | null,
  options?: { throttleMs?: number }
): ConversationTranscript {
  const chat = source ? transcriptChats.get(source)?.chat : undefined
  const { messages } = useChat<MicoUIMessage>({
    chat: chat ?? emptyTranscriptChat,
    throttle: options?.throttleMs
  })
  return { messages }
}

function toUiMessages(messages: ChatMessage[], receipts: SteeringReceipt[] = []): MicoUIMessage[] {
  const byId = new Map(receipts.map((receipt) => [receipt.id, receipt]))
  return messages.map((message) => ({
    id: crypto.randomUUID(),
    role: message.role,
    metadata: message.metadata,
    parts: message.parts.flatMap<MicoUIMessage['parts'][number]>((part) => {
      if (part.type === 'data-steering') {
        const receipt = byId.get(part.data)
        return receipt ? [{ type: 'data-steering', data: receipt }] : []
      }
      if (part.type === 'document') return [{ type: 'data-document', data: part }]
      if (part.type === 'data-skill-invocation') return [{ type: part.type, data: part.data }]
      if (part.type === 'tool-trace') {
        const tool = {
          type: 'dynamic-tool' as const,
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: { ...part.input, __micoPresentation: part.presentation }
        }
        return part.state === 'output-error'
          ? [{ ...tool, state: 'output-error', errorText: part.errorText }]
          : [{ ...tool, state: 'output-available', output: part.output }]
      }
      if (part.type === 'text') return [{ type: 'text', text: part.text, state: 'done' }]
      if (part.type === 'reasoning') return [{ type: 'reasoning', text: part.text, state: 'done' }]
      return []
    })
  }))
}

export {
  type ConversationTranscriptSource,
  createTranscriptSource,
  toUiMessages,
  useConversationTranscript,
  usePendingApprovals,
  useTurnSteering
}
