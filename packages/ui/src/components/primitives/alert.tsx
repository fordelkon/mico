import { Paper } from '@mico/ui/components/primitives/paper'
import { type AlertTone, alertRecipe, useInk, useInkContext, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

const alertVariants = cva(
  'relative isolate grid w-full grid-cols-[0_1fr] items-start gap-y-0.5 rounded-xl border px-4 py-3 text-sm calm:py-2.5 compact:px-3 compact:py-2 has-[>svg:not([data-ink])]:grid-cols-[--spacing(4)_1fr] has-[>svg:not([data-ink])]:gap-x-3 [&>svg:not([data-ink])]:size-4 [&>svg:not([data-ink])]:translate-y-0.5 [&>svg:not([data-ink])]:text-current [&:not(:has(>svg:not([data-ink])))>svg_[data-part=icon-mark]]:hidden data-ink-ready:border-transparent',
  {
    variants: {
      variant: {
        default:
          'border-border bg-surface-primary text-card-foreground data-ink-ready:bg-transparent',
        destructive:
          'border-danger-border bg-danger-surface text-destructive *:data-[slot=alert-description]:text-destructive/90 data-ink-ready:bg-transparent',
        info: 'border-ll-ink-you/40 bg-surface-primary text-card-foreground [&>svg:not([data-ink])]:text-ll-ink-you data-ink-ready:bg-transparent',
        success:
          'border-success/40 bg-success-surface text-card-foreground [&>svg:not([data-ink])]:text-success data-ink-ready:bg-transparent',
        warning:
          'border-warning/40 bg-warning-surface text-card-foreground *:data-[slot=alert-description]:text-text-secondary [&>svg:not([data-ink])]:text-warning data-ink-ready:bg-transparent',
        note: 'border-border-subtle bg-surface-secondary/75 text-foreground *:data-[slot=alert-description]:text-text-secondary'
      }
    },
    defaultVariants: {
      variant: 'default'
    }
  }
)

export type AlertProps = React.ComponentProps<'div'> &
  VariantProps<typeof alertVariants> & {
    ink?: boolean
    seed?: string | number
  }

function Alert({
  className,
  variant,
  ink = true,
  seed,
  role = 'alert',
  ref,
  children,
  ...props
}: AlertProps) {
  const tone: AlertTone = variant ?? 'default'
  const { enabled: inkEnabled } = useInkContext()
  const useInkNote = tone === 'note' && ink && inkEnabled
  const { hostRef, hostProps, node } = useInk({
    recipe: alertRecipe,
    params: { tone },
    kind: 'alert',
    seed,
    still: true,
    enabled: ink && tone !== 'note'
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  if (useInkNote) {
    return (
      <Paper
        data-slot="alert"
        data-variant={tone}
        role={role}
        stock="note"
        shadow="slip"
        radius={12}
        ink={ink}
        seed={seed}
        ref={ref}
        className={cn(
          alertVariants({ variant: tone }),
          'bg-(--ll-sticky-yellow) px-5 py-4 text-ll-ink *:data-[slot=alert-description]:text-ll-ink-soft',
          className
        )}
        {...props}
      >
        {children}
      </Paper>
    )
  }

  return (
    <div
      data-slot="alert"
      data-variant={tone}
      role={role}
      ref={mergedRef}
      {...hostProps}
      className={cn(alertVariants({ variant: tone }), className)}
      {...props}
    >
      {node}
      {children}
    </div>
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-title"
      className={cn('col-start-2 line-clamp-1 min-h-4 font-semibold tracking-tight', className)}
      {...props}
    />
  )
}

function AlertDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        'col-start-2 grid justify-items-start gap-1 text-sm text-muted-foreground [&_p]:leading-relaxed',
        className
      )}
      {...props}
    />
  )
}

export { Alert, AlertDescription, AlertTitle, alertVariants }
