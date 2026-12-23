import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Separator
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

  const statusIndicator =
    customizedCount > 0 ? (
      <Badge
        ink={false}
        size="sm"
        variant="secondary"
        className="ml-auto font-mono text-[11px] tabular-nums"
      >
        {customizedCount} customized
      </Badge>
    ) : summary ? (
      <span className="ml-auto truncate text-xs font-normal text-text-tertiary">{summary}</span>
    ) : (
      <span className="ml-auto text-xs font-normal text-text-tertiary">Default</span>
    )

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
        <CollapsibleContent ink={false} marginRule="pencil" className="pt-3">
          <div className={joinClasses('space-y-4', contentClassName)}>{children}</div>
          {onReset && customizedCount > 0 ? (
            <div className="mt-3 flex items-center justify-between gap-3 border-t border-border-hairline pt-2.5">
              <span className="text-xs text-text-tertiary">
                {customizedCount} advanced {customizedCount === 1 ? 'setting' : 'settings'}{' '}
                customized
              </span>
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
    <Collapsible open={isOpen} onOpenChange={handleOpenChange} className="group/collapsible">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex min-h-10 w-full cursor-pointer items-center gap-2 bg-surface-well/45 px-4 py-2.5 text-[13px] font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary active:bg-surface-active focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-180 ease-ll-out group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
          />
          <span>{title}</span>
          {statusIndicator}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent
        ink={false}
        className="border-t border-border-hairline bg-surface-well/20"
      >
        <div className={joinClasses(settingsRowListClass, contentClassName)}>{children}</div>
        {onReset && customizedCount > 0 ? (
          <div className="flex items-center justify-between gap-3 border-t border-border-hairline bg-surface-well/40 px-4 py-2">
            <span className="text-xs text-text-tertiary">
              {customizedCount} advanced {customizedCount === 1 ? 'setting' : 'settings'} customized
            </span>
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
  SettingsPageShell,
  type SettingsPageShellProps,
  SettingsSectionCard,
  type SettingsSectionCardProps
}
