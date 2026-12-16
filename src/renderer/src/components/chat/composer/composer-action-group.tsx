import { Button, IconSwap, Kbd, Spinner, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { ArrowUpIcon, ListPlusIcon, SignpostIcon, SquareIcon } from 'lucide-react'
import * as React from 'react'

import { EnsureComposerTooltipProvider } from './composer-tooltip-context'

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
  followUpDisabledReason?: string
  onQueue: () => void
  onSteer: () => void
  onStop: () => void
}

type ActionButtonWithTooltipProps = {
  label: string
  tooltip: React.ReactNode
  disabled: boolean
  disabledGuidance?: string
  wrapperClassName?: string
  buttonClassName?: string
  variant: 'default' | 'outline' | 'secondary'
  size: 'sm' | 'icon-lg'
  seed: string
  type: 'button' | 'submit'
  ariaKeyshortcuts?: string
  onClick?: () => void
  children: React.ReactNode
}

function ActionButtonWithTooltip({
  label,
  tooltip,
  disabled,
  disabledGuidance,
  wrapperClassName,
  buttonClassName,
  variant,
  size,
  seed,
  type,
  ariaKeyshortcuts,
  onClick,
  children
}: ActionButtonWithTooltipProps): React.JSX.Element {
  const guidanceId = React.useId()
  const showDisabledGuidance = disabled && Boolean(disabledGuidance)
  const button = (
    <Button
      aria-label={label}
      aria-describedby={showDisabledGuidance ? guidanceId : undefined}
      aria-keyshortcuts={ariaKeyshortcuts}
      className={buttonClassName}
      disabled={disabled}
      ink={true}
      seed={seed}
      size={size}
      type={type}
      variant={variant}
      onClick={onClick}
    >
      {children}
    </Button>
  )

  return (
    <Tooltip>
      {showDisabledGuidance ? (
        <>
          <span id={guidanceId} className="sr-only">
            {disabledGuidance}
          </span>
          {/* A span wrapper lets pointer hover reveal the disabled explanation
              without adding a keyboard focus stop around the disabled button. */}
          <TooltipTrigger asChild>
            <span className={wrapperClassName ? `inline-flex ${wrapperClassName}` : 'inline-flex'}>
              {button}
            </span>
          </TooltipTrigger>
        </>
      ) : (
        <TooltipTrigger asChild>{button}</TooltipTrigger>
      )}
      <TooltipContent side="top">
        {showDisabledGuidance ? disabledGuidance : tooltip}
      </TooltipContent>
    </Tooltip>
  )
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
  followUpDisabledReason,
  onQueue,
  onSteer,
  onStop
}: ComposerActionGroupProps): React.JSX.Element {
  const isMac = window.api.windowControls.platform === 'darwin'
  const followUpDisabled = isSending || isComposing || Boolean(followUpDisabledReason)
  const queueDisabledGuidance =
    followUpDisabledReason ??
    (isComposing
      ? 'Finish composing to queue this message.'
      : isSending
        ? 'Submitting message…'
        : undefined)
  const steerDisabledGuidance =
    followUpDisabledReason ??
    (isComposing
      ? 'Finish composing to steer this reply.'
      : isSending
        ? 'Submitting message…'
        : undefined)

  const primaryDisabled = mode === 'disabled' || (mode === 'send' && (isSending || !canSubmitDraft))
  const primaryLabel =
    isSending && mode !== 'stop'
      ? 'Sending message'
      : mode === 'stop'
        ? 'Stop response'
        : hasSelectedModel || isCompactCommand
          ? 'Send message'
          : 'Select an enabled model to send messages'
  const primaryDisabledGuidance =
    mode === 'disabled'
      ? 'Wait for the current operation to finish before sending.'
      : isSending && mode !== 'stop'
        ? 'Sending message…'
        : !hasSelectedModel && !isCompactCommand
          ? 'Select an enabled model to send messages.'
          : !canSubmitDraft
            ? 'Type a message or attach a file to send.'
            : undefined

  return (
    <EnsureComposerTooltipProvider>
      {showFollowUps && (
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {canQueue && (
            <ActionButtonWithTooltip
              type="button"
              variant="outline"
              size="sm"
              seed="composer-queue"
              buttonClassName="chat-composer-footer__follow-up h-8 gap-1.5 text-xs"
              label="Queue message"
              ariaKeyshortcuts="Control+Enter Meta+Enter"
              tooltip={
                <span className="inline-flex items-center gap-1.5">
                  <span>Send after a successful reply</span>
                  <span className="inline-flex items-center gap-0.5">
                    <Kbd ink={false}>{isMac ? '⌘' : 'Ctrl'}</Kbd>
                    <Kbd ink={false}>↵</Kbd>
                  </span>
                </span>
              }
              disabled={followUpDisabled}
              disabledGuidance={queueDisabledGuidance}
              onClick={onQueue}
            >
              <ListPlusIcon aria-hidden="true" />
              <span>Queue</span>
            </ActionButtonWithTooltip>
          )}
          {canSteer && (
            <ActionButtonWithTooltip
              type="button"
              variant="outline"
              size="sm"
              seed="composer-steer"
              buttonClassName="chat-composer-footer__follow-up h-8 gap-1.5 text-xs"
              label="Steer current reply"
              tooltip="Guide the next model step. Running tools and pending approvals continue unchanged."
              disabled={followUpDisabled}
              disabledGuidance={steerDisabledGuidance}
              onClick={onSteer}
            >
              <SignpostIcon aria-hidden="true" />
              <span>Steer</span>
            </ActionButtonWithTooltip>
          )}
        </div>
      )}
      <ActionButtonWithTooltip
        wrapperClassName={showFollowUps ? 'shrink-0' : 'ml-auto shrink-0'}
        buttonClassName={showFollowUps ? 'size-9 shrink-0' : 'ml-auto size-9 shrink-0'}
        disabled={primaryDisabled}
        disabledGuidance={primaryDisabledGuidance}
        label={primaryLabel}
        tooltip={
          mode === 'stop' ? (
            'Stop response'
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <span>{primaryLabel}</span>
              <Kbd ink={false}>↵</Kbd>
            </span>
          )
        }
        seed="composer-primary-action"
        type={mode === 'stop' ? 'button' : 'submit'}
        variant={mode === 'stop' ? 'secondary' : 'default'}
        size="icon-lg"
        onClick={mode === 'stop' ? onStop : undefined}
      >
        {isSending && mode !== 'stop' ? (
          <Spinner aria-hidden="true" />
        ) : (
          <IconSwap
            from={<ArrowUpIcon aria-hidden="true" />}
            state={mode === 'stop' ? 'to' : 'from'}
            to={<SquareIcon aria-hidden="true" />}
          />
        )}
      </ActionButtonWithTooltip>
    </EnsureComposerTooltipProvider>
  )
}

export { ComposerActionGroup }
