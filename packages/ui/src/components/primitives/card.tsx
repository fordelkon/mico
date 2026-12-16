import { Paper, type PaperProps } from '@mico/ui/components/primitives/paper'
import { type CardRuleStyle, cardRuleRecipe, useInk, useMergedRef } from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

export type CardProps = PaperProps

export type CardHeaderProps = React.ComponentProps<'div'> & {
  bordered?: boolean
  rule?: CardRuleStyle
  ink?: boolean
  seed?: string | number
}

export type CardFooterProps = React.ComponentProps<'div'> & {
  bordered?: boolean
  rule?: CardRuleStyle
  ink?: boolean
  seed?: string | number
}

function hasClass(className: string | undefined, token: string): boolean {
  return Boolean(className && className.split(/\s+/).includes(token))
}

function Card({
  className,
  stock = 'card',
  rules = 'none',
  shadow = 'card',
  ink = true,
  ...props
}: CardProps) {
  return (
    <Paper
      data-slot="card"
      stock={stock}
      rules={rules}
      shadow={shadow}
      ink={ink}
      className={cn('flex flex-col gap-6 py-6 text-card-foreground', className)}
      {...props}
    />
  )
}

function CardHeader({
  className,
  bordered,
  rule = 'pencil',
  ink = true,
  seed,
  ref,
  children,
  ...props
}: CardHeaderProps) {
  const showRule = Boolean(bordered || hasClass(className, 'border-b'))
  const { hostRef, hostProps, node } = useInk({
    recipe: cardRuleRecipe,
    params: { edge: 'bottom', style: rule },
    kind: 'rule',
    seed,
    still: true,
    enabled: ink && showRule
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  return (
    <div
      data-slot="card-header"
      data-bordered={showRule ? '' : undefined}
      ref={mergedRef}
      {...hostProps}
      className={cn(
        '@container/card-header relative isolate grid auto-rows-min grid-rows-[auto_auto] items-start gap-1.5 px-6 has-data-[slot=card-action]:grid-cols-[1fr_auto]',
        showRule && 'border-b border-border-subtle pb-6 data-[ink-ready]:border-transparent',
        className
      )}
      {...props}
    >
      {node}
      {children}
    </div>
  )
}

function CardTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-title"
      className={cn(
        'font-sans text-base leading-snug font-semibold tracking-tight text-card-foreground',
        className
      )}
      {...props}
    />
  )
}

function CardDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-description"
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  )
}

function CardAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-action"
      className={cn('col-start-2 row-span-2 row-start-1 self-start justify-self-end', className)}
      {...props}
    />
  )
}

function CardContent({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card-content" className={cn('px-6', className)} {...props} />
}

function CardFooter({
  className,
  bordered,
  rule = 'pencil',
  ink = true,
  seed,
  ref,
  children,
  ...props
}: CardFooterProps) {
  const showRule = Boolean(bordered || hasClass(className, 'border-t'))
  const { hostRef, hostProps, node } = useInk({
    recipe: cardRuleRecipe,
    params: { edge: 'top', style: rule },
    kind: 'rule',
    seed,
    still: true,
    enabled: ink && showRule
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  return (
    <div
      data-slot="card-footer"
      data-bordered={showRule ? '' : undefined}
      ref={mergedRef}
      {...hostProps}
      className={cn(
        'relative isolate flex items-center px-6',
        showRule && 'border-t border-border-subtle pt-6 data-[ink-ready]:border-transparent',
        className
      )}
      {...props}
    >
      {node}
      {children}
    </div>
  )
}

export { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle }
