import {
  SearchPopover,
  type SearchPopoverProps
} from '@mico/ui/components/composites/search-popover'
import { Button } from '@mico/ui/components/primitives/button'
import {
  type GlidingHighlightItemProps,
  type HighlightKey,
  useGlidingHighlight
} from '@mico/ui/hooks/use-gliding-highlight'
import { cn } from '@mico/ui/lib/utils'
import { CheckIcon } from 'lucide-react'
import * as React from 'react'

const LISTBOX_OPTION_BASE_CLASS =
  'relative z-10 h-auto min-h-8 w-full justify-between gap-2 rounded-md px-2 py-1.5 text-left font-sans text-[13px] font-normal text-text-primary hover:bg-transparent focus-visible:border-transparent focus-visible:bg-transparent focus-visible:ring-0 active:scale-100 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-[Highlight] forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-selected:border-[Highlight]'

function getEnabledOptions(container: HTMLElement): HTMLButtonElement[] {
  const options: HTMLButtonElement[] = []
  for (const node of container.querySelectorAll('[role="option"]')) {
    if (node instanceof HTMLButtonElement && !node.disabled) {
      options.push(node)
    }
  }
  return options
}

function focusOption(option: HTMLButtonElement | undefined): void {
  if (!option) return
  option.focus()
  option.scrollIntoView?.({ block: 'nearest' })
}

type SearchableListboxProps<T> = {
  items: readonly T[]
  getItemKey: (item: T) => string
  getItemText: (item: T) => string
  getItemLabel?: (item: T) => React.ReactNode
  renderItem?: (item: T, state: { selected: boolean }) => React.ReactNode
  selectedKey?: string
  disabled?: boolean
  isItemDisabled?: (item: T) => boolean
  listboxLabel: string
  emptyMessage: React.ReactNode
  closeOnSelect?: boolean
  listboxClassName?: string
  optionClassName?: string
  onSelect: (item: T) => void
  close: () => void
}

type SearchableListboxOptionsProps<T> = Pick<
  SearchableListboxProps<T>,
  | 'items'
  | 'getItemKey'
  | 'getItemText'
  | 'getItemLabel'
  | 'renderItem'
  | 'selectedKey'
  | 'disabled'
  | 'isItemDisabled'
  | 'closeOnSelect'
  | 'optionClassName'
  | 'onSelect'
  | 'close'
> & {
  getItemProps: (key: HighlightKey) => GlidingHighlightItemProps<HTMLButtonElement>
}

function SearchableListboxOptionsImpl<T>({
  items,
  getItemKey,
  getItemText,
  getItemLabel,
  renderItem,
  selectedKey,
  disabled = false,
  isItemDisabled,
  closeOnSelect = true,
  optionClassName,
  onSelect,
  close,
  getItemProps
}: SearchableListboxOptionsProps<T>): React.JSX.Element {
  const buttonClassName = optionClassName
    ? cn(LISTBOX_OPTION_BASE_CLASS, optionClassName)
    : LISTBOX_OPTION_BASE_CLASS

  return (
    <>
      {items.map((item) => {
        const key = getItemKey(item)
        const selected = selectedKey !== undefined && key === selectedKey
        const itemDisabled = disabled || Boolean(isItemDisabled?.(item))
        return (
          <Button
            aria-selected={selectedKey !== undefined ? selected : undefined}
            {...getItemProps(key)}
            className={buttonClassName}
            disabled={itemDisabled}
            ink={false}
            key={key}
            onClick={() => {
              onSelect(item)
              if (closeOnSelect) close()
            }}
            role="option"
            type="button"
            variant="ghost"
          >
            {renderItem ? (
              renderItem(item, { selected })
            ) : (
              <>
                <span className="min-w-0 truncate">
                  {getItemLabel ? getItemLabel(item) : getItemText(item)}
                </span>
                {selected ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-secondary" />
                ) : null}
              </>
            )}
          </Button>
        )
      })}
    </>
  )
}

// SAFETY: React.memo preserves SearchableListboxOptionsImpl's generic props signature at runtime.
const SearchableListboxOptions = React.memo(
  SearchableListboxOptionsImpl
) as typeof SearchableListboxOptionsImpl

/** A keyboard-navigable listbox with a gliding hover/focus highlight pill. */
function SearchableListbox<T>({
  items,
  getItemKey,
  getItemText,
  getItemLabel,
  renderItem,
  selectedKey,
  disabled = false,
  isItemDisabled,
  listboxLabel,
  emptyMessage,
  closeOnSelect = true,
  listboxClassName,
  optionClassName,
  onSelect,
  close
}: SearchableListboxProps<T>): React.JSX.Element {
  const { containerProps, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()
  const listboxRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    const listbox = listboxRef.current
    const popoverContent = listbox?.closest('[data-slot="popover-content"]')
    if (!listbox || !(popoverContent instanceof HTMLElement)) return

    const handlePopoverKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      if (event.target instanceof Node && listbox.contains(event.target)) return

      const options = getEnabledOptions(listbox)
      if (!options.length) return

      event.preventDefault()
      focusOption(event.key === 'ArrowDown' ? options[0] : options.at(-1))
    }

    popoverContent.addEventListener('keydown', handlePopoverKeyDown)
    return () => popoverContent.removeEventListener('keydown', handlePopoverKeyDown)
  }, [])

  React.useEffect(() => {
    if (selectedKey === undefined) return
    const listbox = listboxRef.current
    if (!listbox) return

    const activeOption = listbox.querySelector<HTMLElement>('[aria-selected="true"]')
    activeOption?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedKey])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }

    const listbox = listboxRef.current
    if (!listbox) return

    const options = getEnabledOptions(listbox)
    if (!options.length) return

    const activeIndex = options.findIndex((option) => option === document.activeElement)
    let nextIndex: number | null = null
    if (event.key === 'ArrowDown') {
      nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % options.length
    } else if (event.key === 'ArrowUp') {
      nextIndex =
        activeIndex < 0 ? options.length - 1 : (activeIndex - 1 + options.length) % options.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = options.length - 1
    }

    if (nextIndex === null) return
    event.preventDefault()
    focusOption(options[nextIndex])
  }

  return (
    <div
      aria-label={listboxLabel}
      className={cn('relative max-h-56 overflow-y-auto p-1', listboxClassName)}
      onKeyDown={handleKeyDown}
      ref={listboxRef}
      role="listbox"
      {...containerProps}
    >
      {items.length === 0 ? (
        <p className="py-6 text-center text-[13px] text-text-secondary">{emptyMessage}</p>
      ) : (
        <>
          <span
            {...highlightProps}
            className={cn(highlightProps.className, 'inset-x-1 rounded-sm bg-accent')}
          />
          <SearchableListboxOptions
            close={close}
            closeOnSelect={closeOnSelect}
            disabled={disabled}
            getItemKey={getItemKey}
            getItemLabel={getItemLabel}
            getItemProps={getItemProps}
            getItemText={getItemText}
            isItemDisabled={isItemDisabled}
            items={items}
            onSelect={onSelect}
            optionClassName={optionClassName}
            renderItem={renderItem}
            selectedKey={selectedKey}
          />
        </>
      )}
    </div>
  )
}

type SearchableSelectListboxProps<T> = {
  align?: SearchPopoverProps['align']
  side?: SearchPopoverProps['side']
  contentClassName?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  searchLabel: string
  searchPlaceholder: string
  trigger: React.ReactElement
  items: readonly T[]
  getItemKey: (item: T) => string
  getItemText: (item: T) => string
  getItemLabel?: (item: T) => React.ReactNode
  filterItem?: (item: T, normalizedQuery: string) => boolean
  renderItem?: (item: T, state: { selected: boolean }) => React.ReactNode
  selectedKey?: string
  disabled?: boolean
  isItemDisabled?: (item: T) => boolean
  listboxLabel: string
  emptyMessage: React.ReactNode
  closeOnSelect?: boolean
  listboxClassName?: string
  optionClassName?: string
  onSelect: (item: T) => void
}

/** A searchable popover paired with a keyboard-navigable listbox. */
function SearchableSelectListbox<T>({
  align = 'end',
  side,
  contentClassName,
  open,
  onOpenChange,
  searchLabel,
  searchPlaceholder,
  trigger,
  items,
  getItemKey,
  getItemText,
  getItemLabel,
  filterItem,
  renderItem,
  selectedKey,
  disabled = false,
  isItemDisabled,
  listboxLabel,
  emptyMessage,
  closeOnSelect = true,
  listboxClassName,
  optionClassName,
  onSelect
}: SearchableSelectListboxProps<T>): React.JSX.Element {
  return (
    <SearchPopover
      align={align}
      contentClassName={contentClassName}
      onOpenChange={onOpenChange}
      open={open}
      searchLabel={searchLabel}
      searchPlaceholder={searchPlaceholder}
      side={side}
      trigger={trigger}
    >
      {({ close, query }) => {
        const normalizedQuery = query.trim().toLocaleLowerCase()
        const filteredItems = normalizedQuery
          ? items.filter((item) =>
              filterItem
                ? filterItem(item, normalizedQuery)
                : getItemText(item).toLocaleLowerCase().includes(normalizedQuery)
            )
          : items

        return (
          <SearchableListbox
            close={close}
            closeOnSelect={closeOnSelect}
            disabled={disabled}
            emptyMessage={emptyMessage}
            getItemKey={getItemKey}
            getItemLabel={getItemLabel}
            getItemText={getItemText}
            isItemDisabled={isItemDisabled}
            items={filteredItems}
            listboxClassName={listboxClassName}
            listboxLabel={listboxLabel}
            onSelect={onSelect}
            optionClassName={optionClassName}
            renderItem={renderItem}
            selectedKey={selectedKey}
          />
        )
      }}
    </SearchPopover>
  )
}

export {
  SearchableListbox,
  type SearchableListboxProps,
  SearchableSelectListbox,
  type SearchableSelectListboxProps
}
