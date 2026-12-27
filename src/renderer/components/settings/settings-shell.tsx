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

type SettingsHeaderStyle = React.CSSProperties & {
  '--settings-shell-half-max': string
}

function resolveShellHalfMax(maxWidthClassName: string): string {
  for (const token of maxWidthClassName.split(/\s+/)) {
    switch (token) {
      case 'max-w-2xl':
        return '21rem'
      case 'max-w-3xl':
        return '24rem'
      case 'max-w-4xl':
        return '28rem'
      case 'max-w-5xl':
        return '32rem'
      case 'max-w-6xl':
        return '36rem'
    }
  }
  return '24rem'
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
  const headerStyle: SettingsHeaderStyle | undefined =
    layout === 'scroll'
      ? { '--settings-shell-half-max': resolveShellHalfMax(maxWidthClassName) }
      : undefined

  return (
    <div className="paper-canvas flex min-h-0 flex-1 flex-col overflow-hidden">
      <header
        className="workspace-header-safe shrink-0 px-6 py-3 sm:px-8 sm:py-4"
        style={headerStyle}
      >
        <div
          className={joinClasses(
            'flex flex-wrap items-center justify-between gap-x-6 gap-y-2',
            layout === 'scroll' && joinClasses('mx-auto w-full', maxWidthClassName)
          )}
          data-settings-shell-inner={layout === 'scroll' ? '' : undefined}
        >
          <div className="min-w-0 flex-[1_1_16rem] wrap-anywhere">
            <h1 className="font-serif text-[1.375rem] leading-tight font-semibold tracking-heading text-text-primary">
              {title}
            </h1>
            {description ? (
              <p className="mt-1 max-w-[65ch] text-[13px] leading-relaxed text-pretty text-text-secondary">
                {description}
              </p>
            ) : null}
          </div>
          {actions ? (
            <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </div>
      </header>
      <Separator variant="pencil" />
      {layout === 'split' ? (
        <div
          className={joinClasses('flex min-h-0 flex-1 flex-col overflow-hidden', contentClassName)}
        >
          {children}
        </div>
      ) : (
        <div className="min-h-0 flex-1 scroll-py-5 overflow-y-auto px-6 pt-5 pb-10 sm:px-8">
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
  title?: string | React.ReactElement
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
        'group/anchor flex flex-col gap-3 rounded-xl transition-shadow duration-300 ease-ll-out focus:outline-none motion-reduce:transition-none',
        surface === 'plain' &&
          'data-[anchor-highlight=true]:ring-2 data-[anchor-highlight=true]:ring-brand/60 data-[anchor-highlight=true]:ring-offset-6 data-[anchor-highlight=true]:ring-offset-background',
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
          <div className="min-w-0 flex-[1_1_14rem] wrap-anywhere">
            {title ? (
              <div className="flex items-center gap-1.5">
                <HeadingTag
                  className="text-[15px] leading-snug font-semibold tracking-heading text-text-primary"
                  id={resolvedHeadingId}
                >
                  {title}
                </HeadingTag>
                {tooltip ? (
                  <SettingsHelpTip
                    content={tooltip}
                    label={
                      tooltipLabel ?? (React.isValidElement(title) ? undefined : `About ${title}`)
                    }
                  />
                ) : null}
              </div>
            ) : null}
            {description ? (
              <p className="mt-1 max-w-[68ch] text-[13px] leading-relaxed text-pretty text-text-secondary">
                {description}
              </p>
            ) : null}
          </div>
          {action ? (
            <div className="flex max-w-full flex-wrap items-center gap-2">{action}</div>
          ) : null}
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
    <Collapsible className="group/details min-w-0">
      <CollapsibleTrigger asChild>
        <button
          className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 text-[13px] font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:bg-surface-active focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
          type="button"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-180 ease-ll-out group-data-[state=open]/details:rotate-90 group-hover/details:text-text-secondary motion-reduce:transition-none"
          />
          <span>{title}</span>
          {summary ? (
            <span className="ml-auto truncate text-xs font-normal text-text-tertiary tabular-nums">
              {summary}
            </span>
          ) : null}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2" ink={false}>
        {children}
      </CollapsibleContent>
    </Collapsible>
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

  const statusIndicator =
    !isOpen && (summary || customizedCount > 0) ? (
      <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 text-right text-xs font-normal text-text-secondary tabular-nums">
        {summary ? <span className="wrap-anywhere">{summary}</span> : null}
        {customizedCount > 0 ? (
          <span className="rounded-md bg-surface-well px-1.5 py-0.5">
            {customizedCount} changed
          </span>
        ) : null}
      </span>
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
