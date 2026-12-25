import { splitFieldClass } from '@mico/ui/lib/field-class'
import { textareaRecipe, useInk, useInkContext } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

const BARE_TEXTAREA_CLASS =
  'flex field-sizing-content min-h-16 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40'

const TEXTAREA_FRAME_CLASS =
  'group/textarea-frame relative isolate flex min-h-16 w-full min-w-0 items-stretch rounded-lg border border-input bg-transparent text-base transition-colors md:text-sm dark:bg-input/30 has-[>textarea:focus-visible]:border-ring has-[>textarea:focus-visible]:ring-2 has-[>textarea:focus-visible]:ring-ring/50 has-[>textarea:disabled]:bg-input/50 has-[>textarea:disabled]:opacity-50 dark:has-[>textarea:disabled]:bg-input/80 has-[>textarea[aria-invalid=true]]:border-destructive has-[>textarea[aria-invalid=true]]:ring-2 has-[>textarea[aria-invalid=true]]:ring-destructive/20 dark:has-[>textarea[aria-invalid=true]]:border-destructive/50 dark:has-[>textarea[aria-invalid=true]]:ring-destructive/40 data-ink-ready:border-transparent data-ink-ready:bg-transparent dark:data-ink-ready:bg-transparent data-ink-ready:has-[>textarea:focus-visible]:border-transparent data-ink-ready:has-[>textarea:focus-visible]:ring-0 data-ink-ready:has-[>textarea:disabled]:bg-transparent dark:data-ink-ready:has-[>textarea:disabled]:bg-transparent data-ink-ready:has-[>textarea[aria-invalid=true]]:border-transparent data-ink-ready:has-[>textarea[aria-invalid=true]]:ring-0'

const FRAMED_TEXTAREA_CLASS =
  'flex field-sizing-content min-h-full w-full min-w-0 flex-1 self-stretch border-0 bg-transparent px-2.5 py-2 text-[length:inherit] [text-align:inherit] outline-none group-data-ink-ready/textarea-frame:aria-invalid:pe-8 placeholder:text-muted-foreground disabled:cursor-not-allowed'

const NO_RESIZE_RE = /(?:^|\s)(?:[^\s:]+:)*resize-none(?:\s|$)/

function isAriaInvalid(value: React.AriaAttributes['aria-invalid']): boolean {
  return value === true || value === 'true'
}

function isBorderless(className: string | undefined): boolean {
  return Boolean(className?.split(/\s+/).includes('border-0'))
}

function Textarea({
  className,
  ink = true,
  seed,
  style,
  ref,
  ...props
}: React.ComponentProps<'textarea'> & {
  ink?: boolean
  seed?: string | number
}) {
  const { enabled: inkEnabled } = useInkContext()
  const useInkFrame = ink && inkEnabled && !isBorderless(className)
  const resizable = !NO_RESIZE_RE.test(className ?? '')
  const { hostRef, hostProps, node } = useInk({
    recipe: textareaRecipe,
    params: {
      disabled: Boolean(props.disabled),
      invalid: isAriaInvalid(props['aria-invalid']),
      readOnly: Boolean(props.readOnly),
      grip: resizable
    },
    kind: 'field',
    seed,
    still: true,
    enabled: useInkFrame
  })

  if (!useInkFrame) {
    return (
      <textarea
        ref={ref}
        data-slot="textarea"
        style={style}
        className={cn(BARE_TEXTAREA_CLASS, className)}
        {...props}
      />
    )
  }

  const split = splitFieldClass(className)

  return (
    <span
      data-slot="textarea-frame"
      data-ink-focus="within"
      ref={hostRef}
      {...hostProps}
      style={style}
      className={cn(TEXTAREA_FRAME_CLASS, split.frame)}
    >
      {node}
      <textarea
        ref={ref}
        data-slot="textarea"
        className={cn(FRAMED_TEXTAREA_CLASS, split.control)}
        {...props}
      />
    </span>
  )
}

export { Textarea }
