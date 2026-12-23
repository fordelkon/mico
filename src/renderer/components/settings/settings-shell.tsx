import { Alert, AlertDescription, AlertTitle, Card, Separator } from '@mico/ui'
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  InfoIcon
} from 'lucide-react'
import * as React from 'react'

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

type SettingsPageShellProps = {
  icon: React.ReactNode
  title: string
  description?: React.ReactNode
  actions?: React.ReactNode
  layout?: 'scroll' | 'split'
  contentClassName?: string
  children: React.ReactNode
}

function SettingsPageShell({
  icon,
  title,
  description,
  actions,
  layout = 'scroll',
  contentClassName,
  children
}: SettingsPageShellProps): React.JSX.Element {
  return (
    <div className="paper-canvas flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="workspace-header-safe shrink-0 px-6 py-3 sm:px-8 sm:py-4">
        <div
          className={joinClasses(
            'flex flex-wrap items-start justify-between gap-x-6 gap-y-3 sm:flex-nowrap',
            layout === 'scroll' && 'mx-auto w-full max-w-3xl'
          )}
        >
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border-hairline bg-surface-well text-text-secondary [&_svg]:size-4"
            >
              {icon}
            </span>
            <div className="min-w-0 flex-1">
              <h1 className="font-serif text-[1.25rem] leading-tight font-semibold tracking-heading text-text-primary">
                {title}
              </h1>
              {description ? (
                <p className="mt-1 max-w-xl text-[13px] leading-relaxed text-text-tertiary">
                  {description}
                </p>
              ) : null}
            </div>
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
              'mx-auto flex w-full max-w-3xl flex-col gap-6',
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
  headingId?: string
  headingLevel?: 'h2' | 'h3'
  icon?: React.ReactNode
  title?: React.ReactNode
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
  headingId,
  headingLevel = 'h2',
  icon,
  title,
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
      className={joinClasses('flex flex-col gap-3', className)}
    >
      {hasHeader ? (
        <div
          className={joinClasses(
            'flex flex-wrap items-end justify-between gap-x-4 gap-y-2 px-0.5',
            headerClassName
          )}
        >
          <div className="min-w-0 flex-1">
            {title ? (
              <div className="flex items-center gap-2">
                {icon ? (
                  <span aria-hidden="true" className="shrink-0 text-brand [&_svg]:size-4">
                    {icon}
                  </span>
                ) : null}
                <HeadingTag
                  id={resolvedHeadingId}
                  className="text-sm leading-snug font-semibold tracking-[-0.01em] text-text-primary"
                >
                  {title}
                </HeadingTag>
              </div>
            ) : null}
            {description ? (
              <p className="mt-0.5 text-xs leading-relaxed text-text-tertiary">{description}</p>
            ) : null}
          </div>
          {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
        </div>
      ) : null}
      {surface === 'plain' ? (
        <div className={contentClassName}>{children}</div>
      ) : (
        <Card
          className="gap-0 rounded-xl py-0"
          ink={ink ?? true}
          radius={12}
          shadow="hair"
          stock="card"
        >
          <div className={joinClasses('rounded-xl', padded && 'p-5', contentClassName)}>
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

type SettingsCardAlertProps = SettingsAlertProps & {
  wrapperClassName?: string
}

function SettingsCardAlert({
  wrapperClassName,
  ...props
}: SettingsCardAlertProps): React.JSX.Element {
  return (
    <div className={joinClasses('p-4', wrapperClassName)}>
      <SettingsAlert {...props} />
    </div>
  )
}

export {
  SettingsAlert,
  type SettingsAlertProps,
  type SettingsAlertVariant,
  SettingsCardAlert,
  type SettingsCardAlertProps,
  SettingsDetails,
  SettingsPageShell,
  type SettingsPageShellProps,
  SettingsSectionCard,
  type SettingsSectionCardProps
}
