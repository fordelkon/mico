import type { SteeringReceipt, TurnFailureCode } from '@mico/coding-agent/contracts'
import {
  Button,
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  Spinner,
  useMessageScroller
} from '@mico/ui'
import { type ConversationTranscriptSource, useConversationTranscript } from '@renderer/hooks/chat'
import type { ChatRetryState, MicoUIMessage } from '@renderer/types/chat'
import { ArrowDownIcon, CircleAlertIcon } from 'lucide-react'
import * as React from 'react'

import { ChatMessage } from './chat-message'
import { groupReceipts, SteeringReceiptRow } from './steering-receipts'

// A bounded commit rate keeps long streamed Markdown from exhausting the renderer.
const STREAMING_UPDATE_THROTTLE_MS = 50
const PENDING_ASSISTANT_MESSAGE = {
  id: 'pending-assistant',
  role: 'assistant',
  parts: []
} satisfies MicoUIMessage

/**
 * Readable headings for the persisted failure vocabulary; the detail message
 * still names the specific cause. Outcomes without a persisted kind — live
 * transport errors — stay neutral instead of guessing.
 */
const OUTCOME_HEADINGS = {
  provider_error: 'The model provider request failed',
  step_limit: 'The model reached its step limit',
  token_limit: 'The model reached its output token limit',
  aborted: 'The response was stopped',
  no_model: 'No model is selected',
  process_interrupted: 'The app was closed during the response'
} satisfies Record<TurnFailureCode, string>

type ChatMessageListProps = {
  receipts?: readonly SteeringReceipt[]
  conversationId: string
  scrollToEndRef?: React.Ref<() => void>
  errorMessage?: string
  failureCode?: TurnFailureCode
  isThinkingEnabled?: boolean
  messages: readonly MicoUIMessage[]
  isResponding: boolean
  onRetry?: () => void
  retry?: ChatRetryState
  status?: React.ReactNode
}

type SubscribedChatMessageListProps = Omit<ChatMessageListProps, 'messages'> & {
  source: ConversationTranscriptSource
}

type RetryProgressStyle = React.CSSProperties & { '--retry-delay': string }

function ConversationScrollHandle({ ref }: { ref?: React.Ref<() => void> }): null {
  const { scrollToEnd } = useMessageScroller()
  React.useImperativeHandle(ref, () => () => scrollToEnd({ behavior: 'instant' }), [scrollToEnd])
  return null
}

/**
 * One compact live process row for a scheduled retry; the spinner is real work.
 * The spoken announcement stays stable while the visible countdown ticks, so
 * assistive tech hears one retry notice instead of a new one every 250 ms.
 */
function ChatRetryStatus({ retry }: { retry: ChatRetryState }): React.JSX.Element {
  const [now, setNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(intervalId)
  }, [])

  const remainingSeconds = Math.max(
    0,
    Math.ceil((retry.startedAt + retry.retryDelayMs - now) / 1_000)
  )
  const retryProgressStyle: RetryProgressStyle = {
    '--retry-delay': `${retry.retryDelayMs}ms`
  }

  return (
    <div className="chat-process-row" data-live="true">
      <span aria-hidden="true" className="chat-process-row__node">
        <Spinner className="size-3.5" />
      </span>
      <p className="chat-process-row__label">
        <span aria-hidden="true">
          {remainingSeconds > 0
            ? `Retrying in ${remainingSeconds}s · attempt ${retry.attempt} of ${retry.maxAttempts}.`
            : `Retrying · attempt ${retry.attempt} of ${retry.maxAttempts}.`}
        </span>
        <span className="sr-only" role="status">
          Retrying · attempt {retry.attempt} of {retry.maxAttempts}.
        </span>
      </p>
      <span
        aria-hidden="true"
        className="chat-retry-progress"
        data-testid="retry-progress"
        key={retry.startedAt}
        style={retryProgressStyle}
      />
    </div>
  )
}

function ChatMessageList({
  receipts,
  conversationId,
  scrollToEndRef,
  errorMessage,
  failureCode,
  isThinkingEnabled = true,
  messages,
  isResponding,
  onRetry,
  retry,
  status
}: ChatMessageListProps): React.JSX.Element {
  const latestMessage = messages.at(-1)
  const corrections = React.useMemo(() => groupReceipts(messages, receipts), [messages, receipts])
  // Once the assistant exists, its own visible content determines the pending
  // state so empty protocol events do not replace the mounted message.
  const showPendingActivity = isResponding && latestMessage?.role !== 'assistant'
  const pendingLabel = isThinkingEnabled ? undefined : 'Working'

  return (
    <MessageScrollerProvider key={conversationId} autoScroll defaultScrollPosition="end">
      <ConversationScrollHandle ref={scrollToEndRef} />
      <MessageScroller
        className="chat-message-scroller"
        data-streaming={isResponding ? 'true' : undefined}
      >
        <MessageScrollerViewport>
          <MessageScrollerContent
            aria-busy={isResponding}
            className="mx-auto w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] gap-7 px-4 pt-6 pb-8 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6"
          >
            {/* Preserve the mounted transcript when a response completes so the browser retains scroll position. */}
            <>
              {messages.map((message) => (
                <MessageScrollerItem key={message.id} messageId={message.id}>
                  <ChatMessage
                    message={message}
                    showActions={message.role === 'assistant' && message.id === latestMessage?.id}
                    pendingLabel={pendingLabel}
                    isStreaming={
                      isResponding &&
                      message.role === 'assistant' &&
                      message.id === latestMessage?.id
                    }
                  />
                  {corrections.get(message.id)?.map((receipt) => (
                    <SteeringReceiptRow key={receipt.id} receipt={receipt} />
                  ))}
                </MessageScrollerItem>
              ))}
              {showPendingActivity && (
                <MessageScrollerItem messageId="pending-assistant">
                  <ChatMessage
                    isStreaming
                    message={PENDING_ASSISTANT_MESSAGE}
                    pendingLabel={pendingLabel}
                  />
                </MessageScrollerItem>
              )}
            </>
            {errorMessage && (
              <div className="agent-turn-outcome" role="alert">
                <CircleAlertIcon aria-hidden="true" className="size-4 flex-none" />
                <div className="min-w-0 flex-1">
                  {/* Persisted recovery names the failure kind in the heading;
                      live transport errors keep the neutral wording, and the
                      detail message names what actually happened either way. */}
                  <div className="agent-turn-outcome__heading">
                    {failureCode ? OUTCOME_HEADINGS[failureCode] : 'Response interrupted'}
                  </div>
                  <p className="agent-turn-outcome__detail">{errorMessage}</p>
                </div>
                {onRetry && (
                  <Button
                    className="rounded-lg"
                    ink={false}
                    size="sm"
                    variant="outline"
                    onClick={onRetry}
                  >
                    Try again
                  </Button>
                )}
              </div>
            )}
            {retry && <ChatRetryStatus retry={retry} />}
            {status}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton
          aria-label="Scroll to end"
          className="bottom-5 h-8 w-auto gap-1.5 rounded-full border-border-subtle bg-surface-primary/95 px-3 text-xs font-medium text-text-secondary shadow-ll-slip hover:bg-surface-primary hover:text-text-primary data-[ink-ready]:border-transparent data-[ink-ready]:bg-transparent data-[ink-ready]:shadow-ll-slip data-[ink-ready]:hover:bg-transparent"
          data-streaming={isResponding ? 'true' : undefined}
          render={
            <Button
              className="rounded-full"
              ink={true}
              seed="chat-scroll-latest"
              size="sm"
              variant="outline"
            />
          }
          variant="outline"
        >
          <ArrowDownIcon aria-hidden="true" className="size-3.5" />
          Latest
        </MessageScrollerButton>
      </MessageScroller>
    </MessageScrollerProvider>
  )
}

function SubscribedChatMessageList({
  source,
  ...props
}: SubscribedChatMessageListProps): React.JSX.Element {
  const { messages } = useConversationTranscript(source, {
    throttleMs: STREAMING_UPDATE_THROTTLE_MS
  })

  return <ChatMessageList {...props} messages={messages} />
}

export { ChatMessageList, SubscribedChatMessageList }
