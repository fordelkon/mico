import { Kbd, Popover, PopoverAnchor, PopoverContent } from '@mico/ui'
import type { SkillCatalog } from '@mico/coding-agent/contracts'
import * as React from 'react'

import type { ComposerMenuItem, ComposerQueryMode } from './use-composer-skills'

type ComposerCompletionPopoverProps = {
  open: boolean
  anchorRef: React.RefObject<HTMLDivElement | null>
  menuRef: React.RefObject<HTMLDivElement | null>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  menuId: string
  side: 'top' | 'bottom'
  projectId: string | null | undefined
  draftText: string
  status: 'loading' | 'ready' | 'error'
  queryMode: ComposerQueryMode
  error?: string
  diagnostics: readonly SkillCatalog['diagnostics'][number][]
  matches: readonly ComposerMenuItem[]
  selectedIndex: number
  onDismiss: () => void
  onRetry: () => void
  onSelectIndex: (index: number) => void
  onSelectItem: (item: ComposerMenuItem) => void
}

function ComposerCompletionPopover({
  open,
  anchorRef,
  menuRef,
  textareaRef,
  menuId,
  side,
  projectId,
  draftText,
  status,
  queryMode,
  error,
  diagnostics,
  matches,
  selectedIndex,
  onDismiss,
  onRetry,
  onSelectIndex,
  onSelectItem
}: ComposerCompletionPopoverProps): React.JSX.Element {
  const activeItemRef = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => {
    if (open) activeItemRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [open, selectedIndex, draftText])

  // Commands list before skills; the first skill entry starts the skills group.
  const firstSkillIndex = matches.findIndex((item) => item.kind === 'skill')
  const commandCount = firstSkillIndex === -1 ? matches.length : firstSkillIndex

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onDismiss()
      }}
    >
      <PopoverAnchor virtualRef={anchorRef} />
      {open ? (
        <PopoverContent
          ref={menuRef}
          role="region"
          aria-label="Commands and skills"
          align="start"
          side={side}
          sideOffset={6}
          collisionPadding={12}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            // The textarea owns Escape while composing or navigating suggestions.
            if (document.activeElement === textareaRef.current || event.isComposing)
              event.preventDefault()
            else textareaRef.current?.focus()
          }}
          onInteractOutside={(event) => {
            if (event.target === textareaRef.current) event.preventDefault()
          }}
          className="max-h-[min(19rem,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) gap-0 overflow-hidden rounded-xl p-0 motion-reduce:animate-none"
        >
          <div className="min-h-0 overflow-y-auto overscroll-contain p-1.5">
            {status === 'loading' ? (
              <p role="status" className="px-2 py-2 text-sm text-muted-foreground">
                Loading skills…
              </p>
            ) : null}
            {error ? (
              <div className="px-2 py-2 text-sm">
                <p role="alert">{error}</p>
                <button
                  type="button"
                  className="mt-2 rounded-md px-2 py-1 text-primary hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={onRetry}
                >
                  Retry skills
                </button>
              </div>
            ) : null}
            <div id={menuId} role="listbox" aria-label="Commands and skills">
              {commandCount > 0 && (
                <p className="px-2 py-1 text-xs font-medium text-muted-foreground">Commands</p>
              )}
              {matches.map((item, index) => (
                <React.Fragment key={item.id}>
                  {index === commandCount && (
                    <p className="px-2 py-1 text-xs font-medium text-muted-foreground">Skills</p>
                  )}
                  <button
                    ref={index === selectedIndex ? activeItemRef : undefined}
                    id={`${menuId}-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === selectedIndex}
                    tabIndex={-1}
                    className="flex min-w-0 w-full flex-col gap-1 rounded-lg px-2 py-2 text-left aria-selected:bg-accent aria-selected:text-accent-foreground"
                    onMouseEnter={() => onSelectIndex(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onSelectItem(item)}
                  >
                    {item.kind === 'command' ? (
                      <span className="flex w-full min-w-0 items-baseline gap-2">
                        <span className="font-mono text-xs text-muted-foreground">
                          /{item.name}
                        </span>
                        <span className="truncate text-sm font-medium">{item.label}</span>
                      </span>
                    ) : (
                      <span className="w-full truncate text-sm font-medium">{item.name}</span>
                    )}
                    <span
                      className="w-full truncate text-xs text-muted-foreground"
                      title={item.description}
                    >
                      {item.kind === 'command'
                        ? item.description
                        : item.description.replace(/\s+/g, ' ').trim()}
                    </span>
                  </button>
                </React.Fragment>
              ))}
            </div>
            {status === 'ready' && !matches.length ? (
              queryMode === 'dollar' ? (
                <>
                  <p className="px-2 py-1 text-xs font-medium text-muted-foreground">Skills</p>
                  <p className="px-2 py-2 text-sm text-muted-foreground">
                    {projectId ? 'No matching skills.' : 'Choose a workspace to use skills.'}
                  </p>
                </>
              ) : (
                <p className="px-2 py-2 text-sm text-muted-foreground">No matching commands.</p>
              )
            ) : null}
            {diagnostics.length ? (
              <div className="mt-1 border-t border-border px-2 pt-2 text-xs text-muted-foreground">
                <details>
                  <summary className="cursor-pointer rounded-sm py-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                    {diagnostics.length} skill discovery{' '}
                    {diagnostics.length === 1 ? 'warning' : 'warnings'}
                  </summary>
                  <ul
                    aria-label="Skill discovery warnings"
                    className="mt-2 max-h-32 space-y-3 overflow-y-auto overscroll-contain break-words pr-2 [overflow-wrap:anywhere]"
                  >
                    {diagnostics.map(({ path, message, source }, index) => (
                      <li key={`${source}:${path}:${index}`}>
                        <p className="font-medium text-popover-foreground">{path}</p>
                        <p>{message}</p>
                      </li>
                    ))}
                  </ul>
                </details>
                <button
                  type="button"
                  className="mt-1 rounded-md px-2 py-1 text-primary hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={onRetry}
                >
                  Retry skills
                </button>
              </div>
            ) : null}
          </div>
          <div
            aria-hidden="true"
            className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 border-t border-border-subtle px-3 py-1.5 text-xs text-text-secondary"
          >
            {matches.length > 0 && (
              <>
                <span>
                  <Kbd>↑</Kbd> <Kbd>↓</Kbd> Navigate
                </span>
                <span>
                  <Kbd>↵</Kbd> <Kbd>Tab</Kbd> Select
                </span>
              </>
            )}
            <span>
              <Kbd>esc</Kbd> Close
            </span>
          </div>
        </PopoverContent>
      ) : null}
    </Popover>
  )
}

export { ComposerCompletionPopover }
