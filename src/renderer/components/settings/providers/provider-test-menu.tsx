import { Button, SearchPopover, Spinner } from '@mico/ui'
import type { CatalogModel } from '@renderer/components/providers/provider-library'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { CheckCircle2Icon, ChevronDownIcon, CircleXIcon, ZapIcon } from 'lucide-react'
import * as React from 'react'

type ProviderTestState = 'error' | 'idle' | 'success' | 'testing'

function getEnabledOptions(container: HTMLElement): HTMLButtonElement[] {
  const options: HTMLButtonElement[] = []
  for (const node of container.querySelectorAll('[role="option"]')) {
    if (node instanceof HTMLButtonElement && !node.disabled) {
      options.push(node)
    }
  }
  return options
}

function ProviderTestListbox({
  close,
  filteredModels,
  isTesting,
  onTestModel,
  providerLabel
}: {
  close: () => void
  filteredModels: readonly CatalogModel[]
  isTesting: boolean
  onTestModel: (modelId: string) => void
  providerLabel: string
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
      aria-label={`${providerLabel} models`}
      className="relative max-h-56 overflow-y-auto p-1"
      onKeyDown={handleKeyDown}
      ref={listboxRef}
      role="listbox"
      {...containerProps}
    >
      {filteredModels.length === 0 ? (
        <p className="py-6 text-center text-sm text-text-secondary">No models found.</p>
      ) : (
        <>
          <span
            {...highlightProps}
            className={`${highlightProps.className} inset-x-1 rounded-sm bg-accent`}
          />
          {filteredModels.map((model) => (
            <Button
              {...getItemProps(model.id)}
              className="relative z-10 h-auto min-h-8 w-full justify-start rounded-md px-2 py-1.5 text-left text-sm hover:bg-transparent focus-visible:border-transparent focus-visible:bg-transparent focus-visible:ring-0"
              disabled={isTesting}
              ink={false}
              key={model.id}
              onClick={() => {
                onTestModel(model.modelId)
                close()
              }}
              role="option"
              type="button"
              variant="ghost"
            >
              {model.name}
            </Button>
          ))}
        </>
      )}
    </div>
  )
}

function ProviderTestMenu({
  hasModels,
  isTesting,
  models,
  onTestModel,
  providerLabel,
  testState
}: {
  hasModels: boolean
  isTesting: boolean
  models: CatalogModel[]
  onTestModel: (modelId: string) => void
  providerLabel: string
  testState: ProviderTestState
}): React.JSX.Element {
  return (
    <SearchPopover
      align="end"
      contentClassName="w-72"
      searchLabel={`Search ${providerLabel} models`}
      searchPlaceholder="Search models"
      trigger={
        <Button
          aria-label={`Test ${providerLabel} model`}
          className="group/test-menu h-8 w-12 gap-1 rounded-lg border-border-subtle bg-surface-primary px-1.5 hover:bg-surface-hover"
          disabled={!hasModels}
          ink={false}
          type="button"
          variant="outline"
        >
          {testState === 'testing' ? (
            <Spinner aria-label={`Testing ${providerLabel} model`} />
          ) : testState === 'success' ? (
            <CheckCircle2Icon
              aria-label={`${providerLabel} model test succeeded`}
              className="text-success"
            />
          ) : testState === 'error' ? (
            <CircleXIcon
              aria-label={`${providerLabel} model test failed`}
              className="text-destructive"
            />
          ) : (
            <ZapIcon aria-hidden="true" />
          )}
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3 transition-transform duration-150 ease-out group-data-[state=open]/test-menu:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      }
    >
      {({ close, query }) => {
        const filteredModels = models.filter((model) =>
          model.name.toLowerCase().includes(query.toLowerCase())
        )

        return (
          <ProviderTestListbox
            close={close}
            filteredModels={filteredModels}
            isTesting={isTesting}
            onTestModel={onTestModel}
            providerLabel={providerLabel}
          />
        )
      }}
    </SearchPopover>
  )
}

export { ProviderTestMenu, type ProviderTestState }
