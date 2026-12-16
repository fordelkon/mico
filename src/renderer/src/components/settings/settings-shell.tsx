import {
  Alert,
  AlertDescription,
  AlertTitle,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  type PaperShadow,
  type PaperStock,
  Separator
} from '@mico/ui'
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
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
      <header className="shrink-0 px-6 py-5 sm:px-8 sm:py-6">
        <div
          className={joinClasses(
            'flex flex-wrap items-start justify-between gap-4',
            layout === 'scroll' && 'mx-auto w-full max-w-4xl'
          )}
        >
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-primary/80 text-brand shadow-ll-hair [&_svg]:size-4"
            >
              {icon}
            </span>
            <div className="min-w-0">
              <h1 className="font-serif text-xl leading-tight font-semibold tracking-tight text-text-primary">
                {title}
              </h1>
              {description ? (
                <p className="mt-1 text-sm text-text-tertiary">{description}</p>
              ) : null}
            </div>
          </div>
          {actions ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </div>
      </header>
      <Separator variant="pencil" className="opacity-75" />
      {layout === 'split' ? (
        <div
          className={joinClasses('flex min-h-0 flex-1 flex-col overflow-hidden', contentClassName)}
        >
          {children}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 sm:px-8">
          <div
            className={joinClasses(
              'mx-auto flex w-full max-w-4xl flex-col gap-6',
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
  borderedHeader?: boolean
  stock?: PaperStock
  shadow?: PaperShadow
  ink?: boolean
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
  borderedHeader = false,
  stock = 'card',
  shadow,
  ink = true,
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
    <Card
      as="section"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel ? undefined : resolvedHeadingId}
      stock={stock}
      shadow={shadow}
      ink={ink}
      className={joinClasses('gap-5 py-5', className)}
    >
      {hasHeader ? (
        <CardHeader bordered={borderedHeader} className={headerClassName}>
          {title ? (
            <CardTitle className="flex items-center gap-2">
              {icon ? (
                <span aria-hidden="true" className="shrink-0 text-brand [&_svg]:size-4">
                  {icon}
                </span>
              ) : null}
              <HeadingTag
                id={resolvedHeadingId}
                className="text-base leading-snug font-semibold tracking-tight text-card-foreground"
              >
                {title}
              </HeadingTag>
            </CardTitle>
          ) : null}
          {description ? <CardDescription>{description}</CardDescription> : null}
          {action ? <CardAction>{action}</CardAction> : null}
        </CardHeader>
      ) : null}
      <CardContent className={contentClassName}>{children}</CardContent>
    </Card>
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
  ink = true,
  className,
  children
}: SettingsAlertProps): React.JSX.Element {
  return (
    <Alert variant={variant} role={role} ink={ink} className={className}>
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

export {
  SettingsAlert,
  type SettingsAlertProps,
  type SettingsAlertVariant,
  SettingsPageShell,
  type SettingsPageShellProps,
  SettingsSectionCard,
  type SettingsSectionCardProps
}
