import {
  Alert,
  AlertDescription,
  AlertTitle,
  Card,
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
  InfoIcon
} from 'lucide-react'
import type * as React from 'react'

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
              'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-text-secondary transition-[transform,scale,background-color,color] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.97] active:bg-surface-active focus-visible:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none motion-reduce:active:scale-100',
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
          className="max-w-72 text-left text-xs leading-relaxed font-normal wrap-anywhere"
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

type SettingsSkeletonHeaderStyle = React.CSSProperties & {
  '--settings-shell-half-max': string
}

const SKELETON_HEADER_STYLE: SettingsSkeletonHeaderStyle = {
  '--settings-shell-half-max': '24rem'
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
        style={SKELETON_HEADER_STYLE}
      >
        <div className="mx-auto flex w-full max-w-3xl items-center" data-settings-shell-inner="">
          <Skeleton className="h-6 w-36 rounded-md" />
        </div>
      </header>
      <Separator variant="pencil" />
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
  role = feedbackRole(variant),
  ink = false,
  className,
  children
}: SettingsAlertProps): React.JSX.Element {
  return (
    <Alert className={joinClasses('rounded-xl', className)} ink={ink} role={role} variant={variant}>
      {icon ?? defaultAlertIcon(variant)}
      {title ? <AlertTitle>{title}</AlertTitle> : null}
      <AlertDescription
        className={action ? 'flex w-full flex-wrap items-center justify-between gap-3' : undefined}
      >
        <div className="min-w-0 flex-[1_1_14rem] wrap-anywhere">{children}</div>
        {action ? (
          <div className="flex max-w-full flex-wrap items-center gap-2">{action}</div>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}

function feedbackRole(variant: SettingsAlertVariant): 'alert' | 'status' | 'note' {
  if (variant === 'destructive' || variant === 'warning') return 'alert'
  return variant === 'success' ? 'status' : 'note'
}

const cardAlertToneClasses = {
  default:
    'bg-surface-well text-text-secondary [&>[data-slot=card-alert-icon]]:text-text-secondary',
  destructive:
    'bg-danger-surface text-destructive [&>[data-slot=card-alert-icon]]:text-destructive',
  info: 'bg-surface-well text-text-secondary [&>[data-slot=card-alert-icon]]:text-ll-ink-you',
  note: 'bg-surface-well text-text-secondary [&>[data-slot=card-alert-icon]]:text-text-secondary',
  success: 'bg-success-surface text-success [&>[data-slot=card-alert-icon]]:text-success',
  warning: 'bg-warning-surface text-warning [&>[data-slot=card-alert-icon]]:text-warning'
} as const satisfies Record<SettingsAlertVariant, string>

type SettingsCardAlertProps = SettingsAlertProps & {
  wrapperClassName?: string
}

function SettingsCardAlert({
  variant = 'destructive',
  title,
  icon,
  action,
  role = feedbackRole(variant),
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
        <div className="min-w-0 flex-[1_1_14rem] space-y-0.5 wrap-anywhere">
          {title ? <div className="font-semibold text-current">{title}</div> : null}
          <div className="min-w-0">{children}</div>
        </div>
        {action ? (
          <div className="flex max-w-full flex-wrap items-center gap-2">{action}</div>
        ) : null}
      </div>
    </div>
  )
}

export {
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
}
