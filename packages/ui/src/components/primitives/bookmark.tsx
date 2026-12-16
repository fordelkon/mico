import { type Accent, bookmarkRecipe, useInk, useMergedRef } from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import { Toggle as TogglePrimitive } from 'radix-ui'
import * as React from 'react'

export type BookmarkTone = 'marker' | 'red' | 'green' | 'blue' | 'hi' | Accent
export type BookmarkSize = 'sm' | 'default' | 'lg' | readonly [number, number]

const BOOKMARK_TONE = {
  marker: 'tangerine',
  red: 'tomato',
  green: 'grass',
  blue: 'sky',
  hi: 'lemon',
  tomato: 'tomato',
  tangerine: 'tangerine',
  lemon: 'lemon',
  grass: 'grass',
  teal: 'teal',
  sky: 'sky',
  grape: 'grape',
  bubblegum: 'bubblegum'
} satisfies Record<BookmarkTone, Accent>

const BOOKMARK_FILL_VAR = {
  marker: 'var(--ll-marker)',
  red: 'var(--ll-red)',
  green: 'var(--ll-green)',
  blue: 'var(--ll-sky)',
  hi: 'var(--ll-hi)',
  tomato: 'var(--ll-tomato)',
  tangerine: 'var(--ll-tangerine)',
  lemon: 'var(--ll-lemon)',
  grass: 'var(--ll-grass)',
  teal: 'var(--ll-teal)',
  sky: 'var(--ll-sky)',
  grape: 'var(--ll-grape)',
  bubblegum: 'var(--ll-bubblegum)'
} satisfies Record<BookmarkTone, string>

const BOOKMARK_FILL_CLASS = {
  marker: 'group-data-[state=on]/bookmark:bg-[var(--ll-marker)]',
  red: 'group-data-[state=on]/bookmark:bg-[var(--ll-red)]',
  green: 'group-data-[state=on]/bookmark:bg-[var(--ll-green)]',
  blue: 'group-data-[state=on]/bookmark:bg-[var(--ll-sky)]',
  hi: 'group-data-[state=on]/bookmark:bg-[var(--ll-hi)]',
  tomato: 'group-data-[state=on]/bookmark:bg-[var(--ll-tomato)]',
  tangerine: 'group-data-[state=on]/bookmark:bg-[var(--ll-tangerine)]',
  lemon: 'group-data-[state=on]/bookmark:bg-[var(--ll-lemon)]',
  grass: 'group-data-[state=on]/bookmark:bg-[var(--ll-grass)]',
  teal: 'group-data-[state=on]/bookmark:bg-[var(--ll-teal)]',
  sky: 'group-data-[state=on]/bookmark:bg-[var(--ll-sky)]',
  grape: 'group-data-[state=on]/bookmark:bg-[var(--ll-grape)]',
  bubblegum: 'group-data-[state=on]/bookmark:bg-[var(--ll-bubblegum)]'
} satisfies Record<BookmarkTone, string>

const BOOKMARK_SIZE_CLASS = {
  sm: 'h-9 w-6',
  default: 'h-12 w-8',
  lg: 'h-14 w-9'
} satisfies Record<'sm' | 'default' | 'lg', string>

const RIBBON_SIZE_CLASS = {
  sm: 'h-10 w-6',
  default: 'h-14 w-8',
  lg: 'h-16 w-9'
} satisfies Record<'sm' | 'default' | 'lg', string>

const RIBBON_CLIP_STYLE: React.CSSProperties = {
  clipPath: 'polygon(0 0, 100% 0, 100% 100%, 50% 80%, 0 100%)'
}

const RIBBON_SHADOW = 'data-[state=on]:[&>svg]:[filter:var(--ll-drop-sticker)]'
const FORCED_ON = 'forced-colors:data-[state=on]:bg-[Highlight]'

export type BookmarkProps = React.ComponentProps<typeof TogglePrimitive.Root> & {
  tone?: BookmarkTone
  ink?: boolean
  seed?: string | number
  size?: BookmarkSize
}

function Bookmark({
  className,
  style,
  children,
  ref,
  tone = 'marker',
  ink = true,
  seed,
  size = 'default',
  disabled,
  ...props
}: BookmarkProps) {
  const isPresetSize = size === 'sm' || size === 'default' || size === 'lg'
  const explicitSize = isPresetSize ? undefined : size
  const { hostRef, hostProps, node } = useInk({
    recipe: bookmarkRecipe,
    params: {
      tone: BOOKMARK_TONE[tone],
      mode: 'toggle',
      disabled: Boolean(disabled)
    },
    kind: 'bookmark',
    seed,
    size: explicitSize,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLButtonElement>(hostRef, ref)

  const dimensions: React.CSSProperties | undefined = explicitSize
    ? { width: explicitSize[0], height: explicitSize[1] }
    : undefined

  const needsDefaultLabel =
    children === undefined &&
    props['aria-label'] === undefined &&
    props['aria-labelledby'] === undefined

  return (
    <TogglePrimitive.Root
      data-slot="bookmark"
      data-tone={tone}
      disabled={disabled}
      ref={mergedRef}
      {...hostProps}
      {...props}
      className={cn(
        'group/bookmark relative isolate inline-block shrink-0 cursor-pointer align-top outline-none after:absolute after:-inset-1.5 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50',
        isPresetSize && BOOKMARK_SIZE_CLASS[size],
        RIBBON_SHADOW,
        FORCED_ON,
        className
      )}
      style={{ ...dimensions, ...style }}
    >
      {node}
      <span
        data-slot="bookmark-fallback"
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-0 block border border-dashed border-border-default bg-surface-secondary/70 transition-colors group-data-[ink-ready]/bookmark:hidden group-data-[state=on]/bookmark:border-transparent',
          BOOKMARK_FILL_CLASS[tone]
        )}
        style={RIBBON_CLIP_STYLE}
      />
      {children !== undefined ? (
        <span className="sr-only">{children}</span>
      ) : needsDefaultLabel ? (
        <span className="sr-only">Bookmark</span>
      ) : null}
    </TogglePrimitive.Root>
  )
}

export type BookmarkRibbonProps = React.ComponentProps<'div'> & {
  tone?: BookmarkTone
  ink?: boolean
  seed?: string | number
  size?: BookmarkSize
}

function BookmarkRibbon({
  className,
  style,
  ref,
  tone = 'marker',
  ink = true,
  seed,
  size = 'default',
  ...props
}: BookmarkRibbonProps) {
  const isPresetSize = size === 'sm' || size === 'default' || size === 'lg'
  const explicitSize = isPresetSize ? undefined : size
  const { hostRef, hostProps, node } = useInk({
    recipe: bookmarkRecipe,
    params: {
      tone: BOOKMARK_TONE[tone],
      mode: 'static',
      disabled: false
    },
    kind: 'bookmark',
    seed,
    size: explicitSize,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  const dimensions: React.CSSProperties | undefined = explicitSize
    ? { width: explicitSize[0], height: explicitSize[1] }
    : undefined

  return (
    <div
      data-slot="bookmark-ribbon"
      data-tone={tone}
      aria-hidden="true"
      ref={mergedRef}
      {...hostProps}
      {...props}
      className={cn(
        'group/bookmark-ribbon pointer-events-none relative isolate inline-block shrink-0 [&>svg]:[filter:var(--ll-drop-sticker)]',
        isPresetSize && RIBBON_SIZE_CLASS[size],
        className
      )}
      style={{ ...dimensions, ...style }}
    >
      {node}
      <span
        data-slot="bookmark-fallback"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 block group-data-[ink-ready]/bookmark-ribbon:hidden"
        style={{
          ...RIBBON_CLIP_STYLE,
          backgroundColor: BOOKMARK_FILL_VAR[tone]
        }}
      />
    </div>
  )
}

export { Bookmark, BookmarkRibbon }
