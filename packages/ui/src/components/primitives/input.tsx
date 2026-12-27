import { splitFieldClass } from '@mico/ui/lib/field-class'
import { inputRecipe, useInk, useInkContext } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

const BARE_INPUT_CLASS =
  'h-(--ll-hit,2rem) w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-sm transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40'

const INPUT_FRAME_CLASS =
  'group/input-frame relative isolate flex h-(--ll-hit,2rem) w-full min-w-0 items-center rounded-lg border border-input bg-transparent text-sm transition-colors dark:bg-input/30 has-[>input:focus-visible]:border-ring has-[>input:focus-visible]:ring-2 has-[>input:focus-visible]:ring-ring/50 has-[>input:disabled]:pointer-events-none has-[>input:disabled]:bg-input/50 has-[>input:disabled]:opacity-50 dark:has-[>input:disabled]:bg-input/80 has-[>input[aria-invalid=true]]:border-destructive has-[>input[aria-invalid=true]]:ring-2 has-[>input[aria-invalid=true]]:ring-destructive/20 dark:has-[>input[aria-invalid=true]]:border-destructive/50 dark:has-[>input[aria-invalid=true]]:ring-destructive/40 data-ink-ready:border-transparent data-ink-ready:bg-transparent dark:data-ink-ready:bg-transparent data-ink-ready:has-[>input:focus-visible]:border-transparent data-ink-ready:has-[>input:focus-visible]:ring-0 data-ink-ready:has-[>input:disabled]:bg-transparent dark:data-ink-ready:has-[>input:disabled]:bg-transparent data-ink-ready:has-[>input[aria-invalid=true]]:border-transparent data-ink-ready:has-[>input[aria-invalid=true]]:ring-0'

const FRAMED_INPUT_CLASS =
  'h-full w-full min-w-0 flex-1 border-0 bg-transparent px-2.5 py-1 text-[length:inherit] [text-align:inherit] outline-none group-data-ink-ready/input-frame:aria-invalid:pe-8 file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed'

function isAriaInvalid(value: React.AriaAttributes['aria-invalid']): boolean {
  return value === true || value === 'true'
}

function isBorderless(className: string | undefined): boolean {
  return Boolean(className?.split(/\s+/).includes('border-0'))
}

function Input({
  className,
  type,
  ink = true,
  seed,
  style,
  ref,
  ...props
}: React.ComponentProps<'input'> & {
  ink?: boolean
  seed?: string | number
}) {
  const { enabled: inkEnabled } = useInkContext()
  const useInkFrame = ink && inkEnabled && type !== 'hidden' && !isBorderless(className)
  const { hostRef, hostProps, node } = useInk({
    recipe: inputRecipe,
    params: {
      disabled: Boolean(props.disabled),
      invalid: isAriaInvalid(props['aria-invalid']),
      readOnly: Boolean(props.readOnly)
    },
    kind: 'field',
    seed,
    still: true,
    enabled: useInkFrame
  })

  if (!useInkFrame) {
    return (
      <input
        ref={ref}
        type={type}
        data-slot="input"
        style={style}
        className={cn(BARE_INPUT_CLASS, className)}
        {...props}
      />
    )
  }

  const split = splitFieldClass(className)

  return (
    <span
      data-slot="input-frame"
      data-ink-focus="within"
      ref={hostRef}
      {...hostProps}
      style={style}
      className={cn(INPUT_FRAME_CLASS, split.frame)}
    >
      {node}
      <input
        ref={ref}
        type={type}
        data-slot="input"
        className={cn(FRAMED_INPUT_CLASS, split.control)}
        {...props}
      />
    </span>
  )
}

export { Input }
