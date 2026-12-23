import { Button, SearchPopover } from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { type Appearance, type CodeThemeId, getCodeThemeLabel } from '@shared/theme/theme-registry'
import { CheckIcon, ChevronDownIcon } from 'lucide-react'
import * as React from 'react'

type CodeThemeMenuProps = {
  appearance: Appearance
  codeThemes: readonly CodeThemeId[]
  labelledBy?: string
  onValueChange: (value: CodeThemeId) => void
  value: CodeThemeId
}

function getEnabledOptions(container: HTMLElement): HTMLButtonElement[] {
  const options: HTMLButtonElement[] = []
  for (const node of container.querySelectorAll('[role="option"]')) {
    if (node instanceof HTMLButtonElement && !node.disabled) {
      options.push(node)
    }
  }
  return options
}

function CodeThemeListbox({
  appearance,
  close,
  filteredThemes,
  onValueChange,
  value
}: {
  appearance: Appearance
  close: () => void
  filteredThemes: readonly CodeThemeId[]
  onValueChange: (value: CodeThemeId) => void
  value: CodeThemeId
}): React.JSX.Element {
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
      const target = event.key === 'ArrowDown' ? options[0] : options.at(-1)
      target?.focus()
    }

    popoverContent.addEventListener('keydown', handlePopoverKeyDown)
    return () => popoverContent.removeEventListener('keydown', handlePopoverKeyDown)
  }, [])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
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
    options[nextIndex]?.focus()
  }

  return (
    <div
      aria-label={`${appearance} code themes`}
      className="relative max-h-56 overflow-y-auto p-1"
      onKeyDown={handleKeyDown}
      ref={listboxRef}
      role="listbox"
      {...containerProps}
    >
      {filteredThemes.length === 0 ? (
        <p className="py-6 text-center text-sm text-text-secondary">No code themes found.</p>
      ) : (
        <>
          <span
            {...highlightProps}
            className={`${highlightProps.className} inset-x-1 rounded-sm bg-accent`}
          />
          {filteredThemes.map((id) => (
            <Button
              aria-selected={id === value}
              {...getItemProps(id)}
              className="relative z-10 h-8 w-full justify-between rounded-md px-2 text-left text-sm hover:bg-transparent focus-visible:border-transparent focus-visible:bg-transparent focus-visible:ring-0"
              ink={false}
              key={id}
              onClick={() => {
                onValueChange(id)
                close()
              }}
              role="option"
              type="button"
              variant="ghost"
            >
              {getCodeThemeLabel(id)}
              {id === value ? <CheckIcon aria-hidden="true" className="size-4" /> : null}
            </Button>
          ))}
        </>
      )}
    </div>
  )
}

function CodeThemeMenu({
  appearance,
  codeThemes,
  labelledBy,
  onValueChange,
  value
}: CodeThemeMenuProps): React.JSX.Element {
  return (
    <SearchPopover
      align="end"
      contentClassName="w-64"
      searchLabel={`Search ${appearance} code themes`}
      searchPlaceholder="Search code themes"
      trigger={
        <Button
          aria-label={labelledBy ? undefined : `${appearance} code theme`}
          aria-labelledby={labelledBy}
          className="group/code-theme h-8 min-w-36 justify-between rounded-lg border-border-subtle bg-surface-primary px-2.5 text-sm hover:bg-surface-hover"
          ink={false}
          type="button"
          variant="outline"
        >
          {getCodeThemeLabel(value)}
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3.5 text-text-tertiary transition-transform duration-150 ease-ll-out group-data-[state=open]/code-theme:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      }
    >
      {({ close, query }) => {
        const filteredThemes = codeThemes.filter((id) =>
          getCodeThemeLabel(id).toLowerCase().includes(query.toLowerCase())
        )

        return (
          <CodeThemeListbox
            appearance={appearance}
            close={close}
            filteredThemes={filteredThemes}
            onValueChange={onValueChange}
            value={value}
          />
        )
      }}
    </SearchPopover>
  )
}

export { CodeThemeMenu }
