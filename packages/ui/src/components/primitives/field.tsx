import { separatorRecipe, useInk } from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import { Label as LabelPrimitive } from 'radix-ui'
import * as React from 'react'

const fieldVariants = cva('group/field flex w-full data-[invalid=true]:text-destructive', {
  variants: {
    orientation: {
      vertical: 'flex-col gap-1.5',
      horizontal: 'flex-row items-center gap-3'
    }
  },
  defaultVariants: {
    orientation: 'vertical'
  }
})

export type FieldProps = React.ComponentProps<'div'> &
  VariantProps<typeof fieldVariants> & {
    invalid?: boolean
    disabled?: boolean
  }

function Field({
  className,
  orientation = 'vertical',
  invalid,
  disabled,
  role = 'group',
  ...props
}: FieldProps) {
  return (
    <div
      role={role}
      data-slot="field"
      data-orientation={orientation}
      data-invalid={invalid ? 'true' : undefined}
      data-disabled={disabled ? 'true' : undefined}
      className={cn(fieldVariants({ orientation }), className)}
      {...props}
    />
  )
}

export type FieldLabelProps = React.ComponentProps<typeof LabelPrimitive.Root>

function FieldLabel({ className, ...props }: FieldLabelProps) {
  return (
    <LabelPrimitive.Root
      data-slot="field-label"
      className={cn(
        'inline-flex w-fit items-center gap-1.5 font-sans text-sm leading-snug font-medium text-foreground select-none peer-disabled:cursor-not-allowed peer-disabled:opacity-60 group-data-[disabled=true]/field:cursor-not-allowed group-data-[disabled=true]/field:text-muted-foreground group-data-[invalid=true]/field:text-destructive',
        className
      )}
      {...props}
    />
  )
}

export type FieldDescriptionProps = React.ComponentProps<'p'>

function FieldDescription({ className, ...props }: FieldDescriptionProps) {
  return (
    <p
      data-slot="field-description"
      className={cn(
        'text-xs leading-relaxed text-muted-foreground [&>a]:text-ll-link [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-ll-link-hover',
        className
      )}
      {...props}
    />
  )
}

export interface FieldErrorEntry {
  message?: string
}

export type FieldErrorProps = React.ComponentProps<'div'> & {
  errors?: ReadonlyArray<FieldErrorEntry | undefined>
  ink?: boolean
  seed?: string | number
}

function FieldError({
  className,
  children,
  errors,
  ink = true,
  seed,
  role = 'alert',
  ...props
}: FieldErrorProps) {
  const content = React.useMemo<React.ReactNode>(() => {
    if (children !== undefined && children !== null && children !== false) {
      return children
    }
    if (!errors?.length) {
      return null
    }
    const messages: string[] = []
    const seen = new Set<string>()
    for (const entry of errors) {
      const msg = entry?.message?.trim()
      if (msg && !seen.has(msg)) {
        seen.add(msg)
        messages.push(msg)
      }
    }
    if (messages.length === 0) {
      return null
    }
    if (messages.length === 1) {
      return messages[0]
    }
    return (
      <ul className="ms-4 flex list-disc flex-col gap-0.5">
        {messages.map((msg) => (
          <li key={msg}>{msg}</li>
        ))}
      </ul>
    )
  }, [children, errors])

  const hasContent = content !== null
  const { hostRef, hostProps, node } = useInk({
    recipe: separatorRecipe,
    params: { variant: 'wavy', orientation: 'horizontal' },
    kind: 'underline',
    seed,
    still: true,
    enabled: ink && hasContent
  })

  if (!hasContent) {
    return null
  }

  return (
    <div
      role={role}
      data-slot="field-error"
      className={cn(
        'relative isolate w-fit max-w-full pb-1.5 text-xs leading-snug font-medium text-destructive forced-colors:underline forced-colors:decoration-wavy',
        className
      )}
      {...props}
    >
      {content}
      <span
        data-slot="field-error-accent"
        aria-hidden="true"
        ref={hostRef}
        {...hostProps}
        className="pointer-events-none absolute inset-x-0 bottom-0 block h-1 border-b border-dashed border-destructive/50 [--ll-ink:var(--ll-red)] data-[ink-ready]:border-transparent forced-colors:hidden"
      >
        {node}
      </span>
    </div>
  )
}

export { Field, FieldDescription, FieldError, FieldLabel, fieldVariants }
