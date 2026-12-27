import { Button, IconSwap, Kbd, Spinner, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import { ArrowUpIcon, ListPlusIcon, SignpostIcon, SquareIcon } from 'lucide-react'
import * as React from 'react'

import { useReadingPreference } from '../../settings/appearances/reading-preferences'
import type { LocalCommandDraft } from './composer-commands'
import { EnsureComposerTooltipProvider } from './composer-tooltip-context'

type ComposerActionGroupProps = {
  mode: 'disabled' | 'send' | 'stop'
  isSending: boolean
  isComposing: boolean
  canSubmitDraft: boolean
  hasActiveApproval?: boolean
  hasSelectedModel: boolean
  projectUnavailable: boolean
  localCommand?: LocalCommandDraft['token']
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
  size: 'sm' | 'icon-sm' | 'icon' | 'icon-lg'
  ink?: boolean
  seed?: string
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
  ink = false,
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
      ink={ink}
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
      <TooltipContent side="top" sideOffset={6}>
        {showDisabledGuidance ? disabledGuidance : tooltip}
      </TooltipContent>
    </Tooltip>
  )
}

const ComposerActionGroup = React.memo(function ComposerActionGroup({
  mode,
  isSending,
  isComposing,
  canSubmitDraft,
  hasActiveApproval = false,
  hasSelectedModel,
  projectUnavailable,
  localCommand,
  showFollowUps,
  canQueue,
  canSteer,
  followUpDisabledReason,
  onQueue,
  onSteer,
  onStop
}: ComposerActionGroupProps): React.JSX.Element {
  const isMac = isMacPlatform()
  const followUp = useReadingPreference('followUp')
  const sendKey = useReadingPreference('sendKey')
  const modifiedShortcut = 'Control+Enter Meta+Enter'
  const modifier = <Kbd ink={false}>{isMac ? '⌘' : 'Ctrl'}</Kbd>
  const followUpKeys = (
    <span className="inline-flex items-center gap-0.5">
      {modifier}
      <Kbd ink={false}>↵</Kbd>
    </span>
  )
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
        : 'Send message'
  const primaryDisabledGuidance =
    mode === 'disabled'
      ? 'Wait for the current operation to finish.'
      : isSending && mode !== 'stop'
        ? 'Sending message…'
        : projectUnavailable && !localCommand
          ? 'Choose an available workspace to send messages.'
          : !hasSelectedModel && !localCommand
            ? 'Select a model to send messages.'
            : !canSubmitDraft
              ? 'Type a message or attach a file.'
              : undefined

  const showContext = mode === 'stop' && localCommand === '/context'
  const hasSecondaryAction = showContext || showFollowUps
  const demoteStop = mode === 'stop' && hasActiveApproval
  // Never advertise a fallback shortcut that could send in the wrong turn.
  const primaryFollowUp = followUpDisabled ? null : followUp
  const compactFollowUpShortcut = (
    <Kbd
      aria-hidden="true"
      className="chat-composer-footer__shortcut h-4 min-w-4 bg-brand/12 px-1 text-[10px] font-normal text-brand-ink"
      ink={false}
    >
      {isMac ? '⌘↵' : 'Ctrl↵'}
    </Kbd>
  )
  const primaryFollowUpClass =
    'chat-composer-footer__follow-up h-7 gap-1.5 rounded-lg border border-brand-border bg-brand-surface text-xs font-medium text-brand-ink hover:bg-brand-surface/85'
  const secondaryFollowUpClass =
    'chat-composer-footer__follow-up h-7 gap-1.5 rounded-lg border-0 bg-surface-well text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary'
  const primaryToneClass = demoteStop
    ? 'border-0 bg-surface-well text-text-primary hover:bg-surface-hover'
    : primaryDisabled
      ? 'not-data-ink-ready:bg-muted not-data-ink-ready:text-text-tertiary/60 not-data-ink-ready:disabled:opacity-100'
      : 'text-brand-foreground not-data-ink-ready:bg-brand not-data-ink-ready:shadow-xs not-data-ink-ready:hover:bg-brand/90'

  return (
    <EnsureComposerTooltipProvider>
      {showContext && (
        <Button
          className="ml-auto h-7 shrink-0 rounded-lg"
          disabled={isSending || isComposing}
          ink={false}
          size="sm"
          type="submit"
          variant="secondary"
        >
          Context usage
        </Button>
      )}
      {showFollowUps && (
        <div className="chat-composer-footer__follow-ups ml-auto flex shrink-0 items-center gap-1.5">
          {canQueue && (
            <ActionButtonWithTooltip
              type="button"
              variant="secondary"
              size="sm"
              buttonClassName={
                primaryFollowUp === 'queue' ? primaryFollowUpClass : secondaryFollowUpClass
              }
              label="Queue message"
              ariaKeyshortcuts={primaryFollowUp === 'queue' ? modifiedShortcut : undefined}
              tooltip={
                <span className="inline-flex items-center gap-1.5">
                  <span>Send after this reply</span>
                  {primaryFollowUp === 'queue' && followUpKeys}
                </span>
              }
              disabled={followUpDisabled}
              disabledGuidance={queueDisabledGuidance}
              onClick={onQueue}
            >
              <ListPlusIcon aria-hidden="true" />
              <span>Queue</span>
              {primaryFollowUp === 'queue' && compactFollowUpShortcut}
            </ActionButtonWithTooltip>
          )}
          {canSteer && (
            <ActionButtonWithTooltip
              type="button"
              variant="secondary"
              size="sm"
              buttonClassName={
                primaryFollowUp === 'steer' ? primaryFollowUpClass : secondaryFollowUpClass
              }
              label="Steer current reply"
              ariaKeyshortcuts={primaryFollowUp === 'steer' ? modifiedShortcut : undefined}
              tooltip={
                <span className="inline-flex items-center gap-1.5">
                  <span>Guide the current reply</span>
                  {primaryFollowUp === 'steer' && followUpKeys}
                </span>
              }
              disabled={followUpDisabled}
              disabledGuidance={steerDisabledGuidance}
              onClick={onSteer}
            >
              <SignpostIcon aria-hidden="true" />
              <span>Steer</span>
              {primaryFollowUp === 'steer' && compactFollowUpShortcut}
            </ActionButtonWithTooltip>
          )}
        </div>
      )}
      <ActionButtonWithTooltip
        wrapperClassName={hasSecondaryAction ? 'shrink-0' : 'ml-auto shrink-0'}
        buttonClassName={`${hasSecondaryAction ? '' : 'ml-auto '}size-7 shrink-0 rounded-full ${primaryToneClass}`}
        disabled={primaryDisabled}
        disabledGuidance={primaryDisabledGuidance}
        ink={!demoteStop}
        label={primaryLabel}
        ariaKeyshortcuts={
          mode === 'send' ? (sendKey === 'modified' ? modifiedShortcut : 'Enter') : undefined
        }
        seed="composer-primary-action"
        tooltip={
          mode === 'stop' ? (
            'Stop response'
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <span>{primaryLabel}</span>
              {sendKey === 'modified' && modifier}
              <Kbd ink={false}>↵</Kbd>
            </span>
          )
        }
        type={mode === 'stop' ? 'button' : 'submit'}
        variant={demoteStop ? 'secondary' : 'default'}
        size="icon-sm"
        onClick={mode === 'stop' ? onStop : undefined}
      >
        {isSending && mode !== 'stop' ? (
          <Spinner aria-hidden="true" />
        ) : (
          <IconSwap
            from={<ArrowUpIcon aria-hidden="true" className="size-4 stroke-[2.25]" />}
            state={mode === 'stop' ? 'to' : 'from'}
            to={<SquareIcon aria-hidden="true" className="size-3 fill-current" />}
          />
        )}
      </ActionButtonWithTooltip>
    </EnsureComposerTooltipProvider>
  )
})

export { ComposerActionGroup }
