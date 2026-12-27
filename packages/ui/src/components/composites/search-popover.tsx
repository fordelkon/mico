import { InputGroupInput } from '@mico/ui/components/primitives/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '@mico/ui/components/primitives/popover'
import { cn } from '@mico/ui/lib/utils'
import { SearchIcon, XIcon } from 'lucide-react'
import * as React from 'react'

type SearchPopoverRenderContext = {
  /** Closes the popover and clears the current query. */
  close: () => void
  /** Current search input value; filtering remains the caller's responsibility. */
  query: string
}

type SearchPopoverProps = {
  /** Alignment of the content relative to the trigger. */
  align?: React.ComponentProps<typeof PopoverContent>['align']
  /** Preferred side of the content relative to the trigger. */
  side?: React.ComponentProps<typeof PopoverContent>['side']
  /** Renders results for the query; the caller owns filtering and closes after selection. */
  children: (context: SearchPopoverRenderContext) => React.ReactNode
  /** Additional classes for width, height, or other content-specific layout. */
  contentClassName?: string
  /** Accessible name for the search input. */
  searchLabel: string
  /** Placeholder displayed when the query is empty. */
  searchPlaceholder: string
  /** Single interactive element that opens the popover. */
  trigger: React.ReactElement
  /**
   * Controlled open state; leave unset for the popover to own it. Pair with
   * `onOpenChange` so callers can react to, or suppress behavior while, the
   * popover is open.
   */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

/** A searchable popover that focuses its query on open and clears it on close. */
function SearchPopover({
  align,
  children,
  contentClassName,
  onOpenChange,
  open,
  searchLabel,
  searchPlaceholder,
  side,
  trigger
}: SearchPopoverProps): React.JSX.Element {
  const [isOpenState, setIsOpenState] = React.useState(false)
  const isOpen = open ?? isOpenState
  const [query, setQuery] = React.useState('')
  const searchRef = React.useRef<HTMLInputElement>(null)

  function handleOpenChange(next: boolean): void {
    if (open === undefined) setIsOpenState(next)
    onOpenChange?.(next)
    if (!next) setQuery('')
  }

  return (
    <Popover open={isOpen} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align={align}
        className={cn('gap-0 overflow-hidden p-0', contentClassName)}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          searchRef.current?.focus()
        }}
        side={side}
      >
        <div className="border-b border-border-subtle px-3 transition-colors focus-within:border-brand/60 [&:focus-within_svg]:opacity-80">
          <div className="flex h-10 items-center gap-2">
            <SearchIcon aria-hidden="true" className="size-4 shrink-0 opacity-50" />
            <InputGroupInput
              aria-label={searchLabel}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
                  event.stopPropagation()
                }
              }}
              placeholder={searchPlaceholder}
              ref={searchRef}
              value={query}
            />
            {query.length > 0 ? (
              <button
                aria-label="Clear search"
                className="relative inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-text-tertiary transition-colors after:absolute after:-inset-0.5 hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                onClick={() => {
                  setQuery('')
                  searchRef.current?.focus()
                }}
                type="button"
              >
                <XIcon aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </div>
        </div>
        {isOpen ? children({ close: () => handleOpenChange(false), query }) : null}
      </PopoverContent>
    </Popover>
  )
}

export { SearchPopover, type SearchPopoverProps, type SearchPopoverRenderContext }
