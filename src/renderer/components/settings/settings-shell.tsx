import {
  Button,
  Card,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Separator
} from '@mico/ui'
import { ChevronRightIcon, RotateCcwIcon } from 'lucide-react'
import * as React from 'react'

import type { SettingsDeepHit } from './settings-catalog'
import { settingsRowListClass } from './settings-controls'
import { useSettingsSearchState } from './settings-search-target'
import {
  SettingsAlert,
  type SettingsAlertProps,
  type SettingsAlertVariant,
  SettingsCardAlert,
  type SettingsCardAlertProps,
  SettingsHelpTip,
  type SettingsHelpTipProps,
  SettingsPageSkeleton,
  type SettingsPageSkeletonProps,
  SettingsRowsSkeleton,
  type SettingsRowsSkeletonProps
} from './settings-shell-feedback'

function joinClasses(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

type SettingsPageShellProps = {
  title: string
  description?: React.ReactNode
  actions?: React.ReactNode
  layout?: 'scroll' | 'split'
  maxWidthClassName?: string
  contentClassName?: string
  children: React.ReactNode
}

function SettingsPageShell({
  title,
  description,
  actions,
  layout = 'scroll',
  maxWidthClassName = 'max-w-3xl',
  contentClassName,
  children
}: SettingsPageShellProps): React.JSX.Element {
  return (
    <div className="paper-canvas flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="workspace-header-safe shrink-0 px-6 py-3 sm:px-8 sm:py-4">
        <div
          className={joinClasses(
            'flex flex-wrap items-start justify-between gap-x-6 gap-y-3 sm:flex-nowrap',
            layout === 'scroll' && joinClasses('mx-auto w-full', maxWidthClassName)
          )}
        >
          <div className="min-w-0 flex-1">
            <h1 className="font-serif text-[1.25rem] leading-tight font-semibold tracking-heading text-text-primary">
              {title}
            </h1>
            {description ? (
              <p className="mt-1 text-[13px] leading-relaxed text-text-tertiary">{description}</p>
            ) : null}
          </div>
          {actions ? (
            <div className="flex shrink-0 items-center gap-2 self-center">{actions}</div>
          ) : null}
        </div>
      </header>
      <Separator className="opacity-50" variant="pencil" />
      {layout === 'split' ? (
        <div
          className={joinClasses('flex min-h-0 flex-1 flex-col overflow-hidden', contentClassName)}
        >
          {children}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 sm:px-8">
          <div
            className={joinClasses(
              'mx-auto flex w-full flex-col gap-7',
              maxWidthClassName,
              contentClassName
            )}
          >
            {children}
          </div>
        </div>
      )}
    </div>
  )
}

type SettingsSectionCardProps = {
  'aria-label'?: string
  anchorId?: string
  headingId?: string
  headingLevel?: 'h2' | 'h3'
  title?: React.ReactNode
  tooltip?: React.ReactNode
  tooltipLabel?: string
  description?: React.ReactNode
  action?: React.ReactNode
  surface?: 'card' | 'plain'
  ink?: boolean
  padded?: boolean
  className?: string
  headerClassName?: string
  contentClassName?: string
  children: React.ReactNode
}

function SettingsSectionCard({
  'aria-label': ariaLabel,
  anchorId,
  headingId,
  headingLevel = 'h2',
  title,
  tooltip,
  tooltipLabel,
  description,
  action,
  surface = 'card',
  ink,
  padded = true,
  className,
  headerClassName,
  contentClassName,
  children
}: SettingsSectionCardProps): React.JSX.Element {
  const generatedHeadingId = React.useId()
  const resolvedHeadingId = title ? (headingId ?? generatedHeadingId) : undefined
  const HeadingTag = headingLevel
  const hasHeader = Boolean(title || description || action)

  return (
    <section
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel ? undefined : resolvedHeadingId}
      className={joinClasses(
        'group/anchor flex flex-col gap-3 rounded-xl transition-shadow duration-300 ease-ll-out motion-reduce:transition-none',
        surface === 'plain' &&
          'data-[anchor-highlight=true]:ring-2 data-[anchor-highlight=true]:ring-brand/60 data-[anchor-highlight=true]:ring-offset-4 data-[anchor-highlight=true]:ring-offset-background',
        className
      )}
      data-settings-anchor={anchorId}
      id={anchorId}
      tabIndex={anchorId ? -1 : undefined}
    >
      {hasHeader ? (
        <div
          className={joinClasses(
            'flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-0.5',
            headerClassName
          )}
        >
          <div className="min-w-0 flex-1">
            {title ? (
              <div className="flex items-center gap-1.5">
                <HeadingTag
                  className="text-sm leading-snug font-semibold tracking-[-0.01em] text-text-primary"
                  id={resolvedHeadingId}
                >
                  {title}
                </HeadingTag>
                {tooltip ? <SettingsHelpTip content={tooltip} label={tooltipLabel} /> : null}
              </div>
            ) : null}
            {description ? (
              <p className="mt-1 text-[12px] leading-[1.45] text-text-tertiary">{description}</p>
            ) : null}
          </div>
          {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
        </div>
      ) : null}
      {surface === 'plain' ? (
        <div className={contentClassName}>{children}</div>
      ) : (
        <Card
          className="gap-0 rounded-xl py-0 transition-shadow duration-300 ease-ll-out group-data-[anchor-highlight=true]/anchor:ring-2 group-data-[anchor-highlight=true]/anchor:ring-brand/60 group-data-[anchor-highlight=true]/anchor:ring-offset-2 group-data-[anchor-highlight=true]/anchor:ring-offset-background motion-reduce:transition-none"
          ink={ink ?? true}
          radius={12}
          shadow="hair"
          stock="card"
        >
          <div
            className={joinClasses('overflow-hidden rounded-xl', padded && 'p-5', contentClassName)}
          >
            {children}
          </div>
        </Card>
      )}
    </section>
  )
}

function SettingsDetails({
  title,
  summary,
  children
}: {
  title: string
  summary?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <details className="group/details min-w-0">
      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md text-[13px] font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 ease-ll-out group-open/details:rotate-90 group-hover/details:text-text-secondary motion-reduce:transition-none"
        />
        {title}
        {summary ? (
          <span className="ml-auto truncate text-xs font-normal text-text-tertiary">{summary}</span>
        ) : null}
      </summary>
      <div className="pt-2">{children}</div>
    </details>
  )
}

type SettingsAdvancedPlacement = 'card-footer' | 'standalone' | 'dialog'

type SettingsAdvancedDisclosureProps = {
  revealFor?: readonly SettingsDeepHit['id'][]
  title?: string
  summary?: React.ReactNode
  customizedCount?: number
  defaultOpen?: boolean | 'when-customized'
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onReset?: () => void
  resetLabel?: string
  resetDisabled?: boolean
  placement?: SettingsAdvancedPlacement
  contentClassName?: string
  children: React.ReactNode
}

function SettingsAdvancedDisclosure({
  revealFor,
  title = 'Advanced',
  summary,
  customizedCount = 0,
  defaultOpen = 'when-customized',
  open: controlledOpen,
  onOpenChange,
  onReset,
  resetLabel = 'Reset advanced',
  resetDisabled = false,
  placement = 'card-footer',
  contentClassName,
  children
}: SettingsAdvancedDisclosureProps): React.JSX.Element {
  const [uncontrolledOpen, setUncontrolledOpen] = useSettingsSearchState<boolean>(
    defaultOpen === 'when-customized' ? customizedCount > 0 : defaultOpen,
    (id) => (revealFor?.includes(id) ? true : undefined)
  )
  const isOpen = controlledOpen ?? uncontrolledOpen
  const handleOpenChange = (next: boolean): void => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  const statusIndicator = !isOpen ? (
    customizedCount > 0 ? (
      <span className="ml-auto shrink-0 text-xs font-normal text-text-tertiary tabular-nums">
        {customizedCount} changed
      </span>
    ) : summary ? (
      <span className="ml-auto truncate text-xs font-normal text-text-tertiary">{summary}</span>
    ) : null
  ) : null

  if (placement === 'dialog') {
    return (
      <Collapsible
        className="group/collapsible border-t border-border-hairline pt-3"
        onOpenChange={handleOpenChange}
        open={isOpen}
      >
        <CollapsibleTrigger asChild>
          <button
            className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:bg-surface-active focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
            type="button"
          >
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-180 ease-ll-out group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
            />
            <span>{title}</span>
            {statusIndicator}
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-3" ink={false}>
          <div className={joinClasses('space-y-4', contentClassName)}>{children}</div>
          {onReset && customizedCount > 0 ? (
            <div className="mt-3 flex items-center justify-end border-t border-border-hairline pt-2.5">
              <Button
                disabled={resetDisabled}
                ink={false}
                onClick={onReset}
                size="xs"
                type="button"
                variant="ghost"
              >
                <RotateCcwIcon className="size-3" />
                {resetLabel}
              </Button>
            </div>
          ) : null}
        </CollapsibleContent>
      </Collapsible>
    )
  }

  const body = (
    <Collapsible
      className="group/collapsible"
      data-slot={placement === 'card-footer' ? 'settings-advanced-footer' : undefined}
      onOpenChange={handleOpenChange}
      open={isOpen}
    >
      <CollapsibleTrigger asChild>
        <button
          className="flex min-h-10 w-full cursor-pointer items-center gap-2 px-4 py-2.5 text-[13px] font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:bg-surface-active focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
          type="button"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-180 ease-ll-out group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
          />
          <span>{title}</span>
          {statusIndicator}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border-hairline" ink={false}>
        <div className={contentClassName ?? settingsRowListClass}>{children}</div>
        {onReset && customizedCount > 0 ? (
          <div className="flex items-center justify-end border-t border-border-hairline px-4 py-2">
            <Button
              disabled={resetDisabled}
              ink={false}
              onClick={onReset}
              size="xs"
              type="button"
              variant="ghost"
            >
              <RotateCcwIcon className="size-3" />
              {resetLabel}
            </Button>
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  )

  if (placement === 'standalone') {
    return (
      <SettingsSectionCard contentClassName="overflow-hidden rounded-xl" padded={false}>
        {body}
      </SettingsSectionCard>
    )
  }

  return body
}

export {
  SettingsAdvancedDisclosure,
  type SettingsAdvancedDisclosureProps,
  type SettingsAdvancedPlacement,
  SettingsAlert,
  type SettingsAlertProps,
  type SettingsAlertVariant,
  SettingsCardAlert,
  type SettingsCardAlertProps,
  SettingsDetails,
  SettingsHelpTip,
  type SettingsHelpTipProps,
  SettingsPageShell,
  type SettingsPageShellProps,
  SettingsPageSkeleton,
  type SettingsPageSkeletonProps,
  SettingsRowsSkeleton,
  type SettingsRowsSkeletonProps,
  SettingsSectionCard,
  type SettingsSectionCardProps
}
