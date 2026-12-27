import { Alert, Button, Skeleton, Spinner } from '@mico/ui'
import type { ChatCompactionState, ChatResponseSlice } from '@renderer/hooks/chat'
import { CheckIcon, CircleAlertIcon, CircleMinusIcon } from 'lucide-react'
import * as React from 'react'

const TranscriptSkeleton = React.memo(function TranscriptSkeleton(): React.JSX.Element {
  return (
    <div
      aria-busy="true"
      aria-label="Loading messages"
      className="mx-auto flex w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] flex-1 flex-col gap-(--chat-turn-gap,1.75rem) px-4 pt-6 pb-8 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6"
    >
      <div aria-hidden="true" className="flex justify-end">
        <Skeleton className="h-10 w-56 rounded-(--radius-message) bg-surface-user-message motion-reduce:animate-none" />
      </div>
      <div aria-hidden="true" className="w-full max-w-(--chat-prose-measure,66ch) space-y-2.5">
        <Skeleton className="h-4 w-4/5 rounded-md bg-surface-hover motion-reduce:animate-none" />
        <Skeleton className="h-4 w-full rounded-md bg-surface-hover motion-reduce:animate-none" />
        <Skeleton className="h-4 w-2/3 rounded-md bg-surface-hover motion-reduce:animate-none" />
      </div>
    </div>
  )
})

/**
 * Conversation-local compaction feedback as one compact process row in the
 * reading column's rhythm. The spinner marks only a real in-flight request;
 * settled outcomes keep their own words instead of a spinner or a fake history
 * entry, and dismissal hides only this acknowledged outcome. Failed and
 * cancelled outcomes stay actionable: retry reuses the existing compaction
 * request owner.
 */
const ChatCompactionStatus = React.memo(function ChatCompactionStatus({
  state,
  canRetry,
  onCancel,
  onDismiss,
  onRetry
}: {
  state: ChatCompactionState
  canRetry: boolean
  onCancel: () => void
  onDismiss: () => void
  onRetry: () => void
}): React.JSX.Element {
  if (state.status === 'failed')
    return (
      <div className="chat-process-row" data-tone="failed" role="alert">
        <span aria-hidden="true" className="chat-process-row__node">
          <CircleAlertIcon className="size-3.5" />
        </span>
        <p className="chat-process-row__label">{state.message}</p>
        <span className="chat-process-row__actions">
          <Button
            className="text-text-secondary hover:text-text-primary"
            disabled={!canRetry}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onRetry}
          >
            Retry summary
          </Button>
          <Button
            className="text-text-secondary hover:text-text-primary"
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onDismiss}
          >
            Dismiss
          </Button>
        </span>
      </div>
    )

  if (state.status === 'pending')
    return (
      <>
        <div className="chat-process-row" data-live="true" role="status">
          <span aria-hidden="true" className="chat-process-row__node">
            <Spinner className="size-3.5" />
          </span>
          <p className="chat-process-row__label">Summarizing conversation…</p>
          <span className="chat-process-row__actions">
            <Button
              className="text-text-secondary hover:text-text-primary"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={onCancel}
            >
              Cancel summary
            </Button>
          </span>
        </div>
        {state.error && (
          <div className="chat-process-row" data-tone="failed" role="alert">
            <span aria-hidden="true" className="chat-process-row__node">
              <CircleAlertIcon className="size-3.5" />
            </span>
            <p className="chat-process-row__label">{state.error}</p>
          </div>
        )}
      </>
    )

  return (
    <div className="chat-process-row" role="status">
      <span aria-hidden="true" className="chat-process-row__node">
        {state.status === 'accepted' ? (
          <CheckIcon className="size-3.5 text-success" />
        ) : (
          <CircleMinusIcon className="size-3.5" />
        )}
      </span>
      <p className="chat-process-row__label">
        {state.status === 'accepted' ? 'Conversation summarized.' : 'Summary cancelled.'}
      </p>
      <span className="chat-process-row__actions">
        {state.status === 'cancelled' && (
          <Button
            className="text-text-secondary hover:text-text-primary"
            disabled={!canRetry}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onRetry}
          >
            Retry
          </Button>
        )}
        <Button
          className="text-text-secondary hover:text-text-primary"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={onDismiss}
        >
          Dismiss
        </Button>
      </span>
    </div>
  )
})

const SteeringFeedback = React.memo(function SteeringFeedback({
  steering
}: {
  steering: NonNullable<ChatResponseSlice['steering']>
}): React.JSX.Element {
  const last = steering.receipts.at(-1)
  return (
    <>
      {/* The transcript is aria-busy while a response streams. Announce the acknowledgement immediately. */}
      <span aria-live="polite" className="sr-only">
        {last &&
          `Correction ${steering.receipts.length} ${last.status === 'expired' ? 'not applied' : last.status}.`}
      </span>
      {steering.error && (
        <div className="mx-auto w-full max-w-[calc(min(var(--chat-column-max-width,48rem),64rem)+2rem)] px-4 sm:max-w-[calc(min(var(--chat-column-max-width,48rem),64rem)+3rem)] sm:px-6">
          <Alert
            className="flex items-center gap-2.5 rounded-xl py-2 pr-3 pl-4 text-xs"
            ink={false}
            seed="steering-feedback"
            variant="destructive"
          >
            <span aria-hidden="true" className="flex shrink-0 items-center">
              <CircleAlertIcon className="size-3.5" />
            </span>
            <p className="min-w-0 flex-1 leading-snug">{steering.error}</p>
            <div className="flex shrink-0 items-center gap-1">
              {steering.dismiss ? (
                <Button
                  ink={false}
                  size="xs"
                  type="button"
                  variant="ghost"
                  onClick={steering.dismiss}
                >
                  Dismiss
                </Button>
              ) : (
                <Button
                  ink={false}
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={() => void steering.refresh()}
                >
                  Check status
                </Button>
              )}
            </div>
          </Alert>
        </div>
      )}
    </>
  )
})

export { ChatCompactionStatus, SteeringFeedback, TranscriptSkeleton }
