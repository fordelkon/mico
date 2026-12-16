import { IconSwap, IconTooltipButton, Spinner } from '@mico/ui'
import { ArrowUpIcon, ListPlusIcon, SignpostIcon, SquareIcon } from 'lucide-react'
import * as React from 'react'

type ComposerActionGroupProps = {
  mode: 'disabled' | 'send' | 'stop'
  isSending: boolean
  isComposing: boolean
  canSubmitDraft: boolean
  hasSelectedModel: boolean
  isCompactCommand: boolean
  showFollowUps: boolean
  canQueue: boolean
  canSteer: boolean
  onQueue: () => void
  onSteer: () => void
  onStop: () => void
}

function ComposerActionGroup({
  mode,
  isSending,
  isComposing,
  canSubmitDraft,
  hasSelectedModel,
  isCompactCommand,
  showFollowUps,
  canQueue,
  canSteer,
  onQueue,
  onSteer,
  onStop
}: ComposerActionGroupProps): React.JSX.Element {
  return (
    <>
      {showFollowUps && (
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {canQueue && (
            <IconTooltipButton
              type="button"
              className="chat-composer-footer__follow-up gap-1.5 text-xs"
              label="Queue message"
              aria-keyshortcuts="Control+Enter Meta+Enter"
              tooltip={`Send after a successful reply (${window.api.windowControls.platform === 'darwin' ? '⌘' : 'Ctrl'} + Enter)`}
              icon={
                <>
                  <ListPlusIcon aria-hidden="true" />
                  <span>Queue</span>
                </>
              }
              disabled={isSending || isComposing}
              onClick={onQueue}
            />
          )}
          {canSteer && (
            <IconTooltipButton
              type="button"
              className="chat-composer-footer__follow-up gap-1.5 text-xs"
              label="Steer current reply"
              tooltip="Guide the next model step. Running tools and pending approvals continue unchanged."
              icon={
                <>
                  <SignpostIcon aria-hidden="true" />
                  <span>Steer</span>
                </>
              }
              disabled={isSending || isComposing}
              onClick={onSteer}
            />
          )}
        </div>
      )}
      <IconTooltipButton
        className={showFollowUps ? 'size-9 shrink-0' : 'ml-auto size-9 shrink-0'}
        disabled={mode === 'disabled' || (mode === 'send' && (isSending || !canSubmitDraft))}
        icon={
          isSending && mode !== 'stop' ? (
            <Spinner aria-hidden="true" />
          ) : (
            <IconSwap
              from={<ArrowUpIcon aria-hidden="true" />}
              state={mode === 'stop' ? 'to' : 'from'}
              to={<SquareIcon aria-hidden="true" />}
            />
          )
        }
        label={
          isSending && mode !== 'stop'
            ? 'Sending message'
            : mode === 'stop'
              ? 'Stop response'
              : hasSelectedModel || isCompactCommand
                ? 'Send message'
                : 'Select an enabled model to send messages'
        }
        type={mode === 'stop' ? 'button' : 'submit'}
        variant={mode === 'stop' ? 'secondary' : 'default'}
        size="icon-lg"
        onClick={mode === 'stop' ? onStop : undefined}
      />
    </>
  )
}

export { ComposerActionGroup }
