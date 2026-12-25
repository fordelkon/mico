import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  EnsureTooltipProvider,
  Separator,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  InfoIcon,
  RotateCcwIcon
} from 'lucide-react'
import * as React from 'react'
import { settingsRowListClass } from './settings-controls'

type SettingsAlertVariant = 'default' | 'destructive' | 'info' | 'success' | 'warning' | 'note'

function joinClasses(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

function defaultAlertIcon(variant: SettingsAlertVariant): React.JSX.Element {
  switch (variant) {
    case 'destructive':
      return <AlertCircleIcon aria-hidden="true" />
    case 'warning':
      return <AlertTriangleIcon aria-hidden="true" />
    case 'success':
      return <CheckCircle2Icon aria-hidden="true" />
    case 'note':
      return <BookOpenIcon aria-hidden="true" />
    case 'info':
    case 'default':
      return <InfoIcon aria-hidden="true" />
  }
}

type SettingsHelpTipProps = {
  content: React.ReactNode
  label?: string
  side?: React.ComponentProps<typeof TooltipContent>['side']
  align?: React.ComponentProps<typeof TooltipContent>['align']
  className?: string
}

function SettingsHelpTip({
  content,
  label,
  side = 'top',
  align,
  className
}: SettingsHelpTipProps): React.JSX.Element {
  return (
    <EnsureTooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            className={joinClasses(
              'inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-text-tertiary transition-colors duration-150 ease-ll-out hover:text-text-secondary focus-visible:text-text-secondary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none',
              className
            )}
            type="button"
          >
            <span className="sr-only">{label ?? 'More information'}</span>
            <InfoIcon aria-hidden="true" className="size-3.5" />
          </button>
        </TooltipTrigger>
        <TooltipContent
          align={align}
          className="max-w-64 text-left text-xs leading-relaxed font-normal"
          side={side}
          sideOffset={6}
        >
          {content}
        </TooltipContent>
      </Tooltip>
    </EnsureTooltipProvider>
  )
}

const SKELETON_ROW_WIDTHS = [
  { label: 'w-36', control: 'w-20' },
  { label: 'w-44', control: 'w-32' },
  { label: 'w-32', control: 'w-10' },
  { label: 'w-40', control: 'w-28' }
] as const

type SettingsRowsSkeletonProps = {
  rows?: number
  label?: string | false
  className?: string
}

function SettingsRowsSkeleton({
  rows = 3,
  label = 'Loading settings',
  className
}: SettingsRowsSkeletonProps): React.JSX.Element {
  return (
    <div
      className={joinClasses(settingsRowListClass, className)}
      role={label ? 'status' : undefined}
    >
      {label ? <span className="sr-only">{label}</span> : null}
      {Array.from({ length: rows }, (_, index) => {
        const widths = SKELETON_ROW_WIDTHS[index % SKELETON_ROW_WIDTHS.length]
        return (
          <div
            aria-hidden="true"
            className="flex items-center justify-between gap-5 px-4 py-0.5"
            key={index}
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1.5 py-0.5">
              <Skeleton className={joinClasses('h-3.5 rounded-sm', widths.label)} />
            </div>
            <Skeleton className={joinClasses('h-7 shrink-0 rounded-md', widths.control)} />
          </div>
        )
      })}
    </div>
  )
}

type SettingsPageSkeletonProps = {
  label?: string
  sections?: number
  rowsPerSection?: number
  className?: string
}

function SettingsPageSkeleton({
  label = 'Loading settings',
  sections = 2,
  rowsPerSection = 3,
  className
}: SettingsPageSkeletonProps): React.JSX.Element {
  return (
    <div
      className={joinClasses(
        'paper-canvas flex min-h-0 flex-1 flex-col overflow-hidden',
        className
      )}
      role="status"
    >
      <span className="sr-only">{label}</span>
      <header
        aria-hidden="true"
        className="workspace-header-safe shrink-0 px-6 py-3 sm:px-8 sm:py-4"
      >
        <div className="mx-auto flex w-full max-w-3xl items-center">
          <Skeleton className="h-6 w-36 rounded-md" />
        </div>
      </header>
      <Separator className="opacity-50" variant="pencil" />
      <div aria-hidden="true" className="min-h-0 flex-1 overflow-y-auto px-6 py-5 sm:px-8">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-7">
          {Array.from({ length: sections }, (_, index) => (
            <div className="flex flex-col gap-3" key={index}>
              <div className="px-0.5">
                <Skeleton
                  className={joinClasses('h-4 rounded-sm', index === 0 ? 'w-28' : 'w-36')}
                />
              </div>
              <Card
                className="gap-0 rounded-xl py-0"
                ink={false}
                radius={12}
                shadow="hair"
                stock="card"
              >
                <div className="overflow-hidden rounded-xl">
                  <SettingsRowsSkeleton label={false} rows={rowsPerSection} />
                </div>
              </Card>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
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
                  id={resolvedHeadingId}
                  className="text-sm leading-snug font-semibold tracking-[-0.01em] text-text-primary"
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

type SettingsAlertProps = {
  variant?: SettingsAlertVariant
  title?: React.ReactNode
  icon?: React.ReactNode
  action?: React.ReactNode
  role?: 'alert' | 'status' | 'note'
  ink?: boolean
  className?: string
  children: React.ReactNode
}

function SettingsAlert({
  variant = 'destructive',
  title,
  icon,
  action,
  role = 'alert',
  ink = false,
  className,
  children
}: SettingsAlertProps): React.JSX.Element {
  return (
    <Alert variant={variant} role={role} ink={ink} className={joinClasses('rounded-xl', className)}>
      {icon ?? defaultAlertIcon(variant)}
      {title ? <AlertTitle>{title}</AlertTitle> : null}
      <AlertDescription
        className={action ? 'flex w-full flex-wrap items-center justify-between gap-3' : undefined}
      >
        <div className="min-w-0 flex-1">{children}</div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </AlertDescription>
    </Alert>
  )
}

const cardAlertToneClasses = {
  default:
    'bg-surface-well text-text-secondary [&>[data-slot=card-alert-icon]]:text-text-secondary',
  destructive:
    'bg-danger-surface/65 text-destructive [&>[data-slot=card-alert-icon]]:text-destructive',
  info: 'bg-surface-well text-text-secondary [&>[data-slot=card-alert-icon]]:text-ll-ink-you',
  note: 'bg-surface-well text-text-secondary [&>[data-slot=card-alert-icon]]:text-text-secondary',
  success: 'bg-success-surface/65 text-success [&>[data-slot=card-alert-icon]]:text-success',
  warning: 'bg-warning-surface/65 text-warning [&>[data-slot=card-alert-icon]]:text-warning'
} as const satisfies Record<SettingsAlertVariant, string>

type SettingsCardAlertProps = SettingsAlertProps & {
  wrapperClassName?: string
}

function SettingsCardAlert({
  variant = 'destructive',
  title,
  icon,
  action,
  role = 'alert',
  className,
  wrapperClassName,
  children
}: SettingsCardAlertProps): React.JSX.Element {
  return (
    <div
      className={joinClasses(
        'flex items-start gap-3 border-t border-border-hairline px-4 py-3 text-[13px] leading-relaxed first:border-t-0',
        cardAlertToneClasses[variant],
        wrapperClassName,
        className
      )}
      data-slot="settings-card-alert"
      data-variant={variant}
      role={role}
    >
      <span
        aria-hidden="true"
        className="mt-0.5 shrink-0 [&_svg]:size-4"
        data-slot="card-alert-icon"
      >
        {icon ?? defaultAlertIcon(variant)}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          {title ? <div className="font-semibold text-current">{title}</div> : null}
          <div className="min-w-0">{children}</div>
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
    </div>
  )
}

type SettingsAdvancedPlacement = 'card-footer' | 'standalone' | 'dialog'

type SettingsAdvancedDisclosureProps = {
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
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(() =>
    defaultOpen === 'when-customized' ? customizedCount > 0 : Boolean(defaultOpen)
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
        open={isOpen}
        onOpenChange={handleOpenChange}
        className="group/collapsible border-t border-border-hairline pt-3"
      >
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:bg-surface-active focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
          >
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-180 ease-ll-out group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
            />
            <span>{title}</span>
            {statusIndicator}
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent ink={false} className="pt-3">
          <div className={joinClasses('space-y-4', contentClassName)}>{children}</div>
          {onReset && customizedCount > 0 ? (
            <div className="mt-3 flex items-center justify-end border-t border-border-hairline pt-2.5">
              <Button
                type="button"
                ink={false}
                size="xs"
                variant="ghost"
                disabled={resetDisabled}
                onClick={onReset}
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
      open={isOpen}
      onOpenChange={handleOpenChange}
      className="group/collapsible"
      data-slot={placement === 'card-footer' ? 'settings-advanced-footer' : undefined}
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex min-h-10 w-full cursor-pointer items-center gap-2 px-4 py-2.5 text-[13px] font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:bg-surface-active focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-180 ease-ll-out group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
          />
          <span>{title}</span>
          {statusIndicator}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent ink={false} className="border-t border-border-hairline">
        <div className={contentClassName ?? settingsRowListClass}>{children}</div>
        {onReset && customizedCount > 0 ? (
          <div className="flex items-center justify-end border-t border-border-hairline px-4 py-2">
            <Button
              type="button"
              ink={false}
              size="xs"
              variant="ghost"
              disabled={resetDisabled}
              onClick={onReset}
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
      <SettingsSectionCard padded={false} contentClassName="overflow-hidden rounded-xl">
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
