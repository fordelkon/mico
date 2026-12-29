import type { SteeringReceipt, TurnFailureCode } from '@mico/protocol'
import {
  Button,
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller
} from '@mico/ui'
import { type ConversationTranscriptSource, useConversationTranscript } from '@renderer/hooks/chat'
import type { ChatRetryState, MicoUIMessage } from '@renderer/types/chat'
import { ArrowDownIcon, CircleAlertIcon, RotateCwIcon } from 'lucide-react'
import * as React from 'react'

import { ChatMessage } from './chat-message'
import { groupReceipts, SteeringReceiptRow } from './steering-receipts'

// A bounded commit rate keeps long streamed Markdown from exhausting the renderer.
const STREAMING_UPDATE_THROTTLE_MS = 50
const MESSAGE_ITEM_CLASS_SETTLED = 'chat-message-item--settled'
const MESSAGE_ITEM_CLASS_SETTLED_TAIL = 'chat-message-item--settled chat-message-item--tail'
const MESSAGE_ITEM_CLASS_STREAMING_TAIL = 'chat-message-item--tail'
const PENDING_ASSISTANT_MESSAGE = {
  id: 'pending-assistant',
  role: 'assistant',
  parts: []
} satisfies MicoUIMessage

// Provider and transport messages already describe the cause. A generic
// heading would obscure the actionable part and change during recovery.
const OUTCOME_HEADINGS = {
  provider_error: undefined,
  step_limit: 'Step limit reached',
  token_limit: 'Output limit reached',
  aborted: 'Response stopped',
  no_model: 'No model selected',
  process_interrupted: 'Response interrupted'
} satisfies Record<TurnFailureCode, string | undefined>

type ChatMessageListProps = {
  receipts?: readonly SteeringReceipt[]
  conversationId: string
  scrollToEndRef?: React.Ref<() => void>
  errorMessage?: string
  failureCode?: TurnFailureCode
  isThinkingEnabled?: boolean
  messages: readonly (MicoUIMessage & { label?: React.ReactNode })[]
  pendingLabel?: string
  isResponding: boolean
  onInspectContext?: () => void
  onOpenAgent?: (runId: string) => void
  onRetry?: () => void
  retry?: ChatRetryState
  status?: React.ReactNode
}

type SubscribedChatMessageListProps = Omit<ChatMessageListProps, 'messages'> & {
  source: ConversationTranscriptSource
}

function ConversationScrollHandle({
  isResponding,
  ref
}: {
  isResponding: boolean
  ref?: React.Ref<() => void>
}): null {
  const { scrollToEnd } = useMessageScroller()
  const isRespondingRef = React.useRef(isResponding)
  const pendingFollowRef = React.useRef(false)

  React.useLayoutEffect(() => {
    isRespondingRef.current = isResponding
    if (isResponding && pendingFollowRef.current) {
      pendingFollowRef.current = false
      scrollToEnd({ behavior: 'instant' })
    }
  }, [isResponding, scrollToEnd])

  React.useImperativeHandle(
    ref,
    () => () => {
      if (!isRespondingRef.current) pendingFollowRef.current = true
      scrollToEnd({ behavior: 'instant' })
    },
    [scrollToEnd]
  )
  return null
}

function ChatRetryStatus({ retry }: { retry: ChatRetryState }): React.JSX.Element {
  const deadline = retry.startedAt + retry.retryDelayMs
  const [remainingMs, setRemainingMs] = React.useState(() => deadline - Date.now())

  // Align updates to the next visible second, including after switching chats.
  React.useEffect(() => {
    if (remainingMs <= 0) return
    const nextSecond = Math.ceil(remainingMs / 1_000) - 1
    const timer = window.setTimeout(
      () => setRemainingMs(deadline - Date.now()),
      Math.max(0, deadline - Date.now() - nextSecond * 1_000)
    )
    return () => window.clearTimeout(timer)
  }, [deadline, remainingMs])

  return (
    <div className="agent-activity__live-status flex-wrap tabular-nums">
      <span className="sr-only" role="status">
        Retrying, attempt {retry.attempt} of {retry.maxAttempts}.
      </span>
      <span aria-hidden="true" className="chat-process-row__node">
        <RotateCwIcon
          className={remainingMs > 0 ? 'size-3.5' : 'size-3.5 motion-safe:animate-spin'}
        />
      </span>
      <span aria-hidden="true">
        {retry.retryDelayMs >= 1_000 && remainingMs > 0
          ? `Retrying in ${Math.ceil(remainingMs / 1_000)}s`
          : 'Retrying…'}
      </span>
      <span aria-hidden="true" className="text-xs text-text-tertiary">
        Attempt {retry.attempt} of {retry.maxAttempts}
      </span>
    </div>
  )
}

function ChatFailure({
  message,
  failureCode,
  onRetry
}: {
  message: string
  failureCode?: TurnFailureCode
  onRetry?: () => void
}): React.JSX.Element {
  const heading = failureCode && OUTCOME_HEADINGS[failureCode]
  return (
    <div className="chat-response-failure" role="alert">
      <span aria-hidden="true" className="chat-process-row__node mt-1 text-destructive">
        <CircleAlertIcon className="size-3.5" />
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <div className="min-w-0 leading-6 text-text-secondary wrap-break-word">
          {heading && <p className="font-medium text-text-primary">{heading}</p>}
          <p>{message}</p>
        </div>
        {onRetry && (
          <Button
            className="gap-1.5 text-text-primary"
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onRetry}
          >
            <RotateCwIcon aria-hidden="true" className="size-3.5" />
            Try again
          </Button>
        )}
      </div>
    </div>
  )
}

// Chromium can latch a wheel gesture to the inner trace even after it reaches
// its boundary. Forward only vertical edge gestures and leave native zoom,
// horizontal panning and scrolling inside the trace alone.
function handleTraceWheel(viewport: HTMLDivElement | null) {
  if (!viewport) return
  const onWheel = (event: WheelEvent): void => {
    if (
      !event.cancelable ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
      !(event.target instanceof Element)
    )
      return
    const trace = event.target.closest<HTMLElement>(
      '.tool-trace__content, .thinking-block__reading, .agent-activity__terminal-viewport'
    )
    if (!trace || !viewport.contains(trace)) return
    const atEdge =
      event.deltaY < 0
        ? trace.scrollTop <= 1
        : trace.scrollTop + trace.clientHeight >= trace.scrollHeight - 1
    if (!atEdge) return
    const unit =
      event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? viewport.clientHeight
        : event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : 1
    event.preventDefault()
    viewport.scrollTop += event.deltaY * unit
  }
  viewport.addEventListener('wheel', onWheel, { passive: false })
  return () => viewport.removeEventListener('wheel', onWheel)
}

type ChatMessageRowProps = {
  feedback: React.ReactNode
  isLatestAssistant: boolean
  isMessageStreaming: boolean
  isNearTail: boolean
  message: MicoUIMessage & { label?: React.ReactNode }
  onInspectContext?: () => void
  onOpenAgent?: (runId: string) => void
  pendingLabel?: string
  receipts?: readonly SteeringReceipt[]
  sessionId: string
}

const ChatMessageRow = React.memo(function ChatMessageRow({
  feedback,
  isLatestAssistant,
  isMessageStreaming,
  isNearTail,
  message,
  onInspectContext,
  onOpenAgent,
  pendingLabel,
  receipts,
  sessionId
}: ChatMessageRowProps): React.JSX.Element {
  const itemClassName = isMessageStreaming
    ? isNearTail
      ? MESSAGE_ITEM_CLASS_STREAMING_TAIL
      : undefined
    : isNearTail
      ? MESSAGE_ITEM_CLASS_SETTLED_TAIL
      : MESSAGE_ITEM_CLASS_SETTLED

  return (
    <MessageScrollerItem className={itemClassName} data-role={message.role} messageId={message.id}>
      <ChatMessage
        feedback={feedback}
        isStreaming={isMessageStreaming}
        label={message.label}
        message={message}
        pendingLabel={pendingLabel}
        sessionId={sessionId}
        showActions={isLatestAssistant}
        onInspectContext={message.role === 'assistant' ? onInspectContext : undefined}
        onOpenAgent={message.role === 'assistant' ? onOpenAgent : undefined}
      />
      {receipts?.map((receipt) => (
        <SteeringReceiptRow key={receipt.id} receipt={receipt} />
      ))}
    </MessageScrollerItem>
  )
})

function ChatMessageList({
  receipts,
  conversationId,
  scrollToEndRef,
  errorMessage,
  failureCode,
  isThinkingEnabled = true,
  messages,
  pendingLabel = isThinkingEnabled ? undefined : 'Working',
  isResponding,
  onInspectContext,
  onOpenAgent,
  onRetry,
  retry,
  status
}: ChatMessageListProps): React.JSX.Element {
  const latestMessage = messages.at(-1)
  const corrections = React.useMemo(() => groupReceipts(messages, receipts), [messages, receipts])
  // Once the assistant exists, its own visible content determines the pending
  // state so empty protocol events do not replace the mounted message.
  const latestAssistant = latestMessage?.role === 'assistant' ? latestMessage : undefined
  const feedback = retry ? (
    <ChatRetryStatus key={retry.startedAt} retry={retry} />
  ) : errorMessage ? (
    <ChatFailure message={errorMessage} failureCode={failureCode} onRetry={onRetry} />
  ) : null
  const showPendingActivity = isResponding && !latestAssistant && !feedback
  const [autoScrollHold, setAutoScrollHold] = React.useState(isResponding)

  // Hold autoScroll through the final two animation frames after streaming ends so
  // a large final chunk's ResizeObserver settles at the end, then release it so
  // expanding settled tool or reasoning panels never yanks the viewport downward.
  React.useEffect(() => {
    let firstFrame = 0
    let secondFrame = 0
    if (isResponding) {
      firstFrame = window.requestAnimationFrame(() => {
        setAutoScrollHold(true)
      })
    } else {
      firstFrame = window.requestAnimationFrame(() => {
        secondFrame = window.requestAnimationFrame(() => {
          setAutoScrollHold(false)
        })
      })
    }
    return () => {
      window.cancelAnimationFrame(firstFrame)
      window.cancelAnimationFrame(secondFrame)
    }
  }, [isResponding])

  const shouldAutoScroll = isResponding || autoScrollHold

  return (
    <MessageScrollerProvider
      key={conversationId}
      autoScroll={shouldAutoScroll}
      defaultScrollPosition="end"
    >
      <ConversationScrollHandle isResponding={shouldAutoScroll} ref={scrollToEndRef} />
      <MessageScroller
        className="chat-message-scroller"
        data-streaming={isResponding ? 'true' : undefined}
      >
        <MessageScrollerViewport ref={handleTraceWheel}>
          <MessageScrollerContent
            aria-busy={isResponding && !retry}
            className="mx-auto w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] gap-0 px-4 pt-6 pb-8 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6"
          >
            {/* Preserve the mounted transcript when a response completes so the browser retains scroll position. */}
            <>
              {messages.map((message, index) => {
                const isLatestAssistant = message === latestAssistant
                const isMessageStreaming = isResponding && isLatestAssistant
                const isNearTail = index >= messages.length - 2
                return (
                  <ChatMessageRow
                    key={message.id}
                    feedback={isLatestAssistant ? feedback : null}
                    isLatestAssistant={isLatestAssistant}
                    isMessageStreaming={isMessageStreaming}
                    isNearTail={isNearTail}
                    message={message}
                    pendingLabel={pendingLabel}
                    receipts={corrections.get(message.id)}
                    sessionId={conversationId}
                    onInspectContext={onInspectContext}
                    onOpenAgent={onOpenAgent}
                  />
                )
              })}
              {showPendingActivity && (
                <MessageScrollerItem
                  className="chat-message-item--tail"
                  data-role="assistant"
                  messageId="pending-assistant"
                >
                  <ChatMessage
                    isStreaming
                    message={PENDING_ASSISTANT_MESSAGE}
                    pendingLabel={pendingLabel}
                  />
                </MessageScrollerItem>
              )}
            </>
            {!latestAssistant && feedback}
            {status}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton
          className="bottom-5 h-8 w-auto gap-1.5 rounded-full border-border-default bg-surface-primary px-3 text-xs font-medium text-text-secondary shadow-popover hover:bg-surface-well hover:text-text-primary"
          data-streaming={isResponding ? 'true' : undefined}
          render={<Button ink={false} size="sm" variant="outline" />}
        >
          <ArrowDownIcon aria-hidden="true" className="size-3.5" />
          Jump to latest
          {isResponding ? (
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-brand"
              data-slot="streaming-indicator"
            />
          ) : null}
        </MessageScrollerButton>
      </MessageScroller>
    </MessageScrollerProvider>
  )
}

const SubscribedChatMessageList = React.memo(function SubscribedChatMessageList({
  source,
  ...props
}: SubscribedChatMessageListProps): React.JSX.Element {
  const { messages } = useConversationTranscript(source, {
    throttleMs: STREAMING_UPDATE_THROTTLE_MS
  })

  return <ChatMessageList {...props} messages={messages} />
})

export { ChatMessageList, SubscribedChatMessageList }
