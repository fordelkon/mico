import {
  type BadgeTone,
  type BadgeVariant,
  badgeRecipe,
  tallyWidth,
  useInk,
  useMergedRef
} from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import { Slot } from 'radix-ui'
import * as React from 'react'

const badgeVariants = cva(
  "relative isolate inline-flex w-fit shrink-0 items-center justify-center gap-1 rounded-full border border-transparent font-sans font-medium whitespace-nowrap select-none transition-colors [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-3.5",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground data-ink-ready:bg-transparent',
        secondary: 'bg-secondary text-secondary-foreground data-ink-ready:bg-transparent',
        destructive: 'bg-destructive text-destructive-foreground data-ink-ready:bg-transparent',
        outline: 'border-border text-foreground data-ink-ready:border-transparent',
        ghost:
          'text-foreground hover:bg-accent hover:text-accent-foreground data-ink-ready:hover:bg-transparent',
        success:
          'border-success/40 bg-success-surface text-success data-ink-ready:border-transparent',
        warning:
          'border-warning/40 bg-warning-surface text-warning data-ink-ready:border-transparent'
      },
      size: {
        sm: "h-5 px-2 text-xs leading-none has-[>svg:not([data-ink])]:ps-1.5 [&_svg:not([data-ink]):not([class*='size-'])]:size-3",
        default:
          'h-6 px-2.5 text-xs leading-none has-[>svg:not([data-ink])]:ps-2 calm:h-5.5 compact:h-5',
        lg: "h-7 px-3 text-sm leading-none has-[>svg:not([data-ink])]:ps-2.5 [&_svg:not([data-ink]):not([class*='size-'])]:size-4"
      }
    },
    defaultVariants: {
      variant: 'default',
      size: 'default'
    }
  }
)

type BadgeVariantName = NonNullable<VariantProps<typeof badgeVariants>['variant']>
type BadgeSizeName = NonNullable<VariantProps<typeof badgeVariants>['size']>

const badgeBaseClassCache = new Map<string, string>()

function getBadgeBaseClass(
  variant: BadgeVariantName,
  size: BadgeSizeName,
  counted: boolean
): string {
  const key = `${variant}|${size}|${counted ? '1' : '0'}`
  let cached = badgeBaseClassCache.get(key)
  if (cached === undefined) {
    cached = cn(badgeVariants({ variant, size }), counted && 'll-num min-w-6 px-1.5')
    badgeBaseClassCache.set(key, cached)
  }
  return cached
}

const RECIPE_VARIANT = {
  default: 'default',
  secondary: 'secondary',
  destructive: 'destructive',
  outline: 'outline',
  ghost: 'ghost',
  success: 'outline',
  warning: 'outline'
} satisfies Record<BadgeVariantName, BadgeVariant>

const BADGE_HEIGHT = {
  sm: 20,
  default: 24,
  lg: 28
} satisfies Record<BadgeSizeName, number>

const TALLY_MAX = 20

export type BadgeProps = Omit<React.ComponentProps<'span'>, 'ref'> &
  VariantProps<typeof badgeVariants> & {
    ref?: React.Ref<HTMLElement>
    tone?: BadgeTone
    count?: number
    max?: number
    tally?: boolean
    asChild?: boolean
    ink?: boolean
    seed?: string | number
  }

function Badge({
  className,
  variant,
  size,
  tone,
  count,
  max = 99,
  tally = false,
  asChild = false,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: BadgeProps) {
  const v: BadgeVariantName = variant ?? 'default'
  const s: BadgeSizeName = size ?? 'default'
  const tallied = !asChild && ink && tally && count !== undefined && count > 0 && count <= TALLY_MAX
  const hoverable = asChild || props.onClick !== undefined
  const { hostRef, hostProps, node } = useInk({
    recipe: badgeRecipe,
    params: {
      variant: RECIPE_VARIANT[v],
      size: s,
      tone,
      borderTone: v === 'success' || v === 'warning' ? v : undefined,
      tally: tallied ? count : undefined,
      hoverable
    },
    kind: 'chip',
    seed,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLElement>(hostRef, ref)

  if (asChild) {
    const baseClass = getBadgeBaseClass(v, s, false)
    return (
      <Slot.Root
        data-slot="badge"
        data-variant={v}
        data-size={s}
        ref={mergedRef}
        {...hostProps}
        {...props}
        className={className ? cn(baseClass, className) : baseClass}
      >
        <Slot.Slottable>{children}</Slot.Slottable>
        {node}
      </Slot.Root>
    )
  }

  const shown =
    children ?? (count === undefined ? undefined : count > max ? `${max}+` : String(count))
  const baseClass = getBadgeBaseClass(v, s, count !== undefined)

  return (
    <span
      data-slot="badge"
      data-variant={v}
      data-size={s}
      ref={mergedRef}
      {...hostProps}
      {...props}
      className={className ? cn(baseClass, className) : baseClass}
    >
      {node}
      {tallied ? (
        <>
          <span className="sr-only">{shown}</span>
          <span
            aria-hidden="true"
            data-slot="badge-tally"
            className="inline-block h-full"
            style={{ width: tallyWidth(count, BADGE_HEIGHT[s]) }}
          />
        </>
      ) : (
        shown
      )}
    </span>
  )
}

export { Badge, badgeVariants }
