import type { SkillCatalog } from '@mico/coding-agent/contracts'
import { Badge, Kbd, Paper, Popover, PopoverAnchor, PopoverContent, Separator } from '@mico/ui'
import { sourceLabels } from '@renderer/components/settings/skills/skill-presentation'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import * as React from 'react'

import type { ComposerMenuItem, ComposerQueryMode } from './use-composer-skills'

type ComposerCompletionPopoverProps = {
  open: boolean
  anchorRef: React.RefObject<HTMLElement | null>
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
  const { clearHighlight, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()
  const itemNodesRef = React.useRef(new Map<number, HTMLButtonElement>())
  const lastHighlightedIndexRef = React.useRef<number | null>(null)

  React.useLayoutEffect(() => {
    if (!open || !matches.length) {
      lastHighlightedIndexRef.current = null
      clearHighlight()
      return
    }
    const activeNode = itemNodesRef.current.get(selectedIndex)
    if (!activeNode) return
    activeNode.scrollIntoView?.({ block: 'nearest' })
    if (lastHighlightedIndexRef.current !== selectedIndex) {
      lastHighlightedIndexRef.current = selectedIndex
      // Keep the gliding highlight synchronized when keyboard navigation updates
      // aria-activedescendant while DOM focus stays inside the textarea.
      activeNode.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    }
  }, [clearHighlight, draftText, matches, open, selectedIndex])

  // Commands list before skills; the first skill entry starts the skills group.
  const firstSkillIndex = matches.findIndex((item) => item.kind === 'skill')
  const commandCount = firstSkillIndex === -1 ? matches.length : firstSkillIndex
  const hasMeasuredHighlight =
    Number(highlightProps.style.height) > 0 && highlightProps.style.opacity === 1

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
          ink={false}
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
          className="w-(--radix-popover-trigger-width) gap-0 border-0 bg-transparent p-0 shadow-none ring-0 motion-reduce:animate-none"
        >
          <Paper
            stock="slip"
            shadow="slip"
            ink={true}
            radius={12}
            seed="composer-completion"
            className="flex max-h-[min(19rem,var(--radix-popover-content-available-height))] w-full flex-col rounded-xl"
          >
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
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
              <div
                id={menuId}
                role="listbox"
                aria-label="Commands and skills"
                className="relative flex flex-col"
              >
                <span
                  {...highlightProps}
                  className={`${highlightProps.className} inset-x-0 rounded-lg bg-accent`}
                />
                {commandCount > 0 && (
                  <p className="relative z-10 px-2 py-1 text-xs font-medium text-muted-foreground">
                    Commands
                  </p>
                )}
                {matches.map((item, index) => {
                  const itemProps = getItemProps(index)
                  return (
                    <React.Fragment key={item.id}>
                      {index === commandCount && (
                        <p className="relative z-10 px-2 py-1 text-xs font-medium text-muted-foreground">
                          Skills
                        </p>
                      )}
                      <button
                        ref={(node) => {
                          itemProps.ref(node)
                          if (node) itemNodesRef.current.set(index, node)
                          else itemNodesRef.current.delete(index)
                        }}
                        id={`${menuId}-${index}`}
                        type="button"
                        role="option"
                        aria-selected={index === selectedIndex}
                        tabIndex={-1}
                        className={
                          hasMeasuredHighlight
                            ? 'relative z-10 flex w-full min-w-0 flex-col gap-1 rounded-lg px-2 py-2 text-left aria-selected:text-accent-foreground'
                            : 'relative z-10 flex w-full min-w-0 flex-col gap-1 rounded-lg px-2 py-2 text-left aria-selected:bg-accent aria-selected:text-accent-foreground'
                        }
                        onFocus={itemProps.onFocus}
                        onMouseEnter={(event) => {
                          lastHighlightedIndexRef.current = index
                          itemProps.onMouseEnter(event)
                          if (index !== selectedIndex) onSelectIndex(index)
                        }}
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
                          <span className="flex w-full min-w-0 items-baseline justify-between gap-2">
                            <span className="flex min-w-0 items-baseline gap-0.5">
                              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                                $
                              </span>
                              <span className="min-w-0 truncate text-sm font-medium">
                                {item.name}
                              </span>
                            </span>
                            <Badge
                              variant="outline"
                              size="sm"
                              ink={false}
                              className="shrink-0 font-normal text-text-secondary"
                            >
                              {sourceLabels[item.source]}
                            </Badge>
                          </span>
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
                  )
                })}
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
                <div className="mt-1 border-t border-border-subtle px-2 pt-2 text-xs text-muted-foreground">
                  <details>
                    <summary className="cursor-pointer rounded-sm py-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                      {diagnostics.length} skill discovery{' '}
                      {diagnostics.length === 1 ? 'warning' : 'warnings'}
                    </summary>
                    <ul
                      aria-label="Skill discovery warnings"
                      className="mt-2 max-h-32 space-y-3 overflow-y-auto overscroll-contain pr-2 wrap-anywhere"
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
            <Separator variant="hairline" ink={false} className="bg-border-hairline" />
            <div
              aria-hidden="true"
              className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 rounded-b-[11px] bg-surface-well/70 px-3 py-1.5 text-xs text-text-tertiary"
            >
              {matches.length > 0 && (
                <>
                  <span className="inline-flex items-center gap-1">
                    <Kbd
                      className="border border-border-subtle bg-surface-well text-text-secondary"
                      ink={false}
                    >
                      ↑
                    </Kbd>
                    <Kbd
                      className="border border-border-subtle bg-surface-well text-text-secondary"
                      ink={false}
                    >
                      ↓
                    </Kbd>
                    <span>Navigate</span>
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Kbd
                      className="border border-border-subtle bg-surface-well text-text-secondary"
                      ink={false}
                    >
                      ↵
                    </Kbd>
                    <Kbd
                      className="border border-border-subtle bg-surface-well text-text-secondary"
                      ink={false}
                    >
                      Tab
                    </Kbd>
                    <span>Select</span>
                  </span>
                </>
              )}
              <span className="inline-flex items-center gap-1">
                <Kbd
                  className="border border-border-subtle bg-surface-well text-text-secondary"
                  ink={false}
                >
                  esc
                </Kbd>
                <span>Close</span>
              </span>
            </div>
          </Paper>
        </PopoverContent>
      ) : null}
    </Popover>
  )
}

export { ComposerCompletionPopover }
