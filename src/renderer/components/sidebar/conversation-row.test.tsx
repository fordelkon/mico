import { SidebarProvider } from '@mico/ui'
import type { Conversation } from '@renderer/types/chat'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ConversationRow } from './conversation-row'

type RowProps = ComponentProps<typeof ConversationRow>

function rowProps(conversation: Conversation, overrides: Partial<RowProps> = {}): RowProps {
  return {
    conversation,
    isResponding: false,
    onDeleteConversation: vi.fn<RowProps['onDeleteConversation']>(async () => {}),
    onRenameConversation: vi.fn<RowProps['onRenameConversation']>(async () => {}),
    onSelectConversation: vi.fn<RowProps['onSelectConversation']>(),
    selected: false,
    ...overrides
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('ConversationRow', () => {
  it('user opens actions when a summary is pending, then deletion shows a compaction hint', async () => {
    const user = userEvent.setup()
    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps({ id: 'conversation-1', title: 'Design notes' }, { isCompacting: true })}
        />
      </SidebarProvider>
    )
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeVisible()
    const dropdownDelete = screen.getByRole('menuitem', { name: 'Delete' })
    expect(dropdownDelete).toHaveAttribute('aria-disabled', 'true')
    expect(dropdownDelete).toHaveAccessibleDescription('Unavailable while compacting')
    expect(screen.getByText('Unavailable while compacting')).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: 'Compact context' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Cancel summary' })).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Design notes' }))
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeVisible()
    const contextDelete = screen.getByRole('menuitem', { name: 'Delete' })
    expect(contextDelete).toHaveAttribute('aria-disabled', 'true')
    expect(contextDelete).toHaveAccessibleDescription('Unavailable while compacting')
    expect(screen.getByText('Unavailable while compacting')).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: 'Compact context' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Cancel summary' })).not.toBeInTheDocument()
  })

  it('user sees a full-title tooltip when a title is clipped, then short titles stay clean', () => {
    const observers = new Map<Element, () => void>()

    class ResizeObserverMock {
      constructor(private readonly callback: () => void) {}

      observe(target: Element): void {
        observers.set(target, this.callback)
      }

      disconnect(): void {
        observers.clear()
      }
    }

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)

    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps({ id: 'conversation-1', title: 'A very long conversation title' })}
        />
        <ConversationRow {...rowProps({ id: 'conversation-2', title: 'Short title' })} />
      </SidebarProvider>
    )

    const setTitleDimensions = (title: string, scrollWidth: number): HTMLSpanElement => {
      const titleElement = [...observers.keys()].find((element) => element.textContent === title)
      if (!(titleElement instanceof HTMLSpanElement)) {
        throw new Error('Conversation title must be observed for truncation.')
      }

      Object.defineProperties(titleElement, {
        clientWidth: { configurable: true, value: 100 },
        scrollWidth: { configurable: true, value: scrollWidth }
      })

      const observer = observers.get(titleElement)
      if (!observer) throw new Error('Conversation title must be observed for truncation.')
      act(() => observer())
      return titleElement
    }

    const longTitle = setTitleDimensions('A very long conversation title', 220)
    const shortTitle = setTitleDimensions('Short title', 100)

    expect(longTitle).toHaveAttribute('title', 'A very long conversation title')
    expect(shortTitle).not.toHaveAttribute('title')
  })

  it('user views chats with timestamps when idle or responding, then relative times or spinners appear', () => {
    const now = Date.UTC(2026, 5, 10, 12, 0, 0)
    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps(
            { id: 'now-chat', title: 'Fresh chat', lastActivityAt: now - 15_000 },
            { now }
          )}
        />
        <ConversationRow
          {...rowProps(
            { id: 'min-chat', title: 'Minutes chat', lastActivityAt: now - 2 * 60_000 },
            { now }
          )}
        />
        <ConversationRow
          {...rowProps(
            { id: 'hour-chat', title: 'Hours chat', lastActivityAt: now - 3 * 3_600_000 },
            { now }
          )}
        />
        <ConversationRow
          {...rowProps(
            { id: 'day-chat', title: 'Days chat', lastActivityAt: now - 2 * 86_400_000 },
            { now }
          )}
        />
        <ConversationRow
          {...rowProps(
            { id: 'busy-chat', title: 'Busy chat', lastActivityAt: now - 5 * 60_000 },
            { isResponding: true, now }
          )}
        />
      </SidebarProvider>
    )

    expect(screen.getByText('now')).toBeVisible()
    expect(screen.getByText('2m')).toBeVisible()
    expect(screen.getByText('3h')).toBeVisible()
    expect(screen.getByText('2d')).toBeVisible()
    expect(screen.queryByText('5m')).not.toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Generating response' })).toBeVisible()
  })

  it('user presses F2 on a focused row when renaming, then inline edit opens without switching chats', async () => {
    const user = userEvent.setup()
    const onSelectConversation = vi.fn<RowProps['onSelectConversation']>()
    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps(
            { id: 'conversation-1', title: 'Design notes' },
            { onSelectConversation, selected: false }
          )}
        />
      </SidebarProvider>
    )

    const button = screen.getByRole('button', { name: 'Design notes' })
    button.focus()
    await user.keyboard('{F2}')

    expect(onSelectConversation).not.toHaveBeenCalled()
    const input = screen.getByRole('textbox', { name: 'Conversation title' })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('Design notes')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'Conversation title' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Design notes' })).toHaveFocus()
  })

  it('user double-clicks an inactive or active row when navigating, then only the active row renames', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn<RowProps['onSelectConversation']>()

    function ControlledRows(): React.JSX.Element {
      const [activeId, setActiveId] = React.useState('active')
      const select = (id: string, options?: { focusComposer?: boolean }): void => {
        onSelect(id, options)
        setActiveId(id)
      }
      return (
        <SidebarProvider>
          <ConversationRow
            {...rowProps(
              { id: 'inactive', title: 'Inactive chat' },
              { onSelectConversation: select, selected: activeId === 'inactive' }
            )}
          />
          <ConversationRow
            {...rowProps(
              { id: 'active', title: 'Active chat' },
              { onSelectConversation: select, selected: activeId === 'active' }
            )}
          />
        </SidebarProvider>
      )
    }

    render(<ControlledRows />)

    await user.dblClick(screen.getByRole('button', { name: 'Inactive chat' }))
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect).toHaveBeenCalledWith('inactive', undefined)
    expect(screen.queryByRole('textbox', { name: 'Conversation title' })).not.toBeInTheDocument()

    // Now that the row is already active, double-clicking opens inline rename without re-selecting.
    onSelect.mockClear()
    await user.dblClick(screen.getByRole('button', { name: 'Inactive chat' }))
    expect(onSelect).toHaveBeenCalledOnce()
    expect(screen.getByRole('textbox', { name: 'Conversation title' })).toHaveValue('Inactive chat')
  })

  it('user can rename when choosing Rename, then the input is focused and selected', async () => {
    const user = userEvent.setup()

    render(
      <SidebarProvider>
        <ConversationRow {...rowProps({ id: 'conversation-1', title: 'Design notes' })} />
      </SidebarProvider>
    )

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Design notes' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }))

    const input = await screen.findByRole('textbox', { name: 'Conversation title' })
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('Conversation title must render as an input.')
    }
    await waitFor(() => expect(input).toHaveFocus())
    expect(input).toHaveValue('Design notes')
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe('Design notes'.length)
  })

  it('user saves a title when renaming fails, then the draft stays editable for retry', async () => {
    const user = userEvent.setup()
    const rename = vi
      .fn<(_id: string, _title: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('Could not rename this conversation. Try again.'))
      .mockResolvedValue(undefined)
    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps(
            { id: 'conversation-1', title: 'Design notes' },
            { onRenameConversation: rename, selected: true }
          )}
        />
      </SidebarProvider>
    )
    await user.dblClick(screen.getByRole('button', { name: 'Design notes' }))
    const input = screen.getByRole('textbox', { name: 'Conversation title' })
    await user.clear(input)
    await user.type(input, 'Release notes{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent('Try again.')
    expect(screen.getByRole('textbox', { name: 'Conversation title' })).toHaveValue('Release notes')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument())
    expect(rename).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([false, true])(
    'user deletes a chat when persistence fails with reduced motion=%s, then its row recovers',
    async (reducedMotion) => {
      const user = userEvent.setup()
      // The browser preference is external to jsdom; exercise both deletion paths deterministically.
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: reducedMotion && query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: vi.fn<MediaQueryList['addEventListener']>(),
        removeEventListener: vi.fn<MediaQueryList['removeEventListener']>()
      }))
      const remove = vi
        .fn<(_id: string) => Promise<void>>()
        .mockRejectedValueOnce(new Error('Could not delete this conversation. Try again.'))
        .mockResolvedValue(undefined)
      render(
        <SidebarProvider>
          <ConversationRow
            {...rowProps(
              { id: 'conversation-1', title: 'Design notes' },
              { onDeleteConversation: remove }
            )}
          />
        </SidebarProvider>
      )
      const requestDelete = async (): Promise<void> => {
        await user.click(screen.getByRole('button', { name: 'More actions' }))
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
        await user.click(screen.getByRole('button', { name: 'Delete chat' }))
        if (!reducedMotion) {
          // jsdom lacks AnimationEvent, so React listens for the WebKit-prefixed completion.
          // Deliver the named keyframe event explicitly; jsdom does not execute CSS animations.
          const completion = new Event('webkitAnimationEnd', { bubbles: true })
          Object.defineProperty(completion, 'animationName', { value: 'conversation-row-delete' })
          fireEvent(screen.getByRole('listitem'), completion)
        }
      }
      await requestDelete()

      expect(await screen.findByRole('alert')).toHaveTextContent('Try again.')
      expect(screen.getByRole('button', { name: 'Design notes' })).toBeEnabled()
      expect(screen.getByRole('listitem')).not.toHaveAttribute('aria-busy')
      await requestDelete()
      await waitFor(() => expect(remove).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    }
  )

  it('user sees a streaming indicator when responding, then the menu still opens', async () => {
    const user = userEvent.setup()

    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps(
            { id: 'conversation-1', title: 'Design notes' },
            { isResponding: true, selected: true }
          )}
        />
      </SidebarProvider>
    )

    expect(screen.getByRole('status', { name: 'Generating response' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'More actions' }))

    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeVisible()
  })

  it('user sees the indicator delay offset after 500 ms when appearing, then it holds', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)

    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps({ id: 'conversation-1', title: 'Design notes' }, { isResponding: true })}
        />
      </SidebarProvider>
    )

    const spinner = screen.getByRole('status', { name: 'Generating response' })
    expect(spinner).not.toHaveStyle({ animationDelay: '-0.5s' })

    await act(() => vi.advanceTimersByTime(500))

    expect(spinner).toHaveStyle({ animationDelay: '-0.5s' })
  })

  it('user views selected and unselected rows when navigating, then aria-current marks only the active chat', () => {
    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps({ id: 'conversation-1', title: 'Active chat' }, { selected: true })}
        />
        <ConversationRow
          {...rowProps({ id: 'conversation-2', title: 'Other chat' }, { selected: false })}
        />
      </SidebarProvider>
    )

    expect(screen.getByRole('button', { name: 'Active chat' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.getByRole('button', { name: 'Other chat' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('button', { name: 'Active chat' })).not.toHaveAttribute('aria-pressed')
  })

  it('user deletes a chat when animationend never fires, then the fallback timer completes deletion', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const remove = vi.fn<(_id: string) => Promise<void>>().mockResolvedValue(undefined)

    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps(
            { id: 'conversation-1', title: 'Design notes' },
            { onDeleteConversation: remove }
          )}
        />
      </SidebarProvider>
    )

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    await user.click(screen.getByRole('button', { name: 'Delete chat' }))

    expect(remove).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400)
    })

    expect(remove).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledWith('conversation-1')
  })

  it('user views conversation rows when listing chats, then row controls avoid per-row ink overlays', () => {
    // Electron preload supplies platform metadata for shortcut labels.
    vi.stubGlobal('api', { windowControls: { platform: 'darwin' } })

    render(
      <SidebarProvider>
        <ConversationRow {...rowProps({ id: 'conversation-1', title: 'Design notes' })} />
        <ConversationRow
          {...rowProps({ id: 'conversation-2', title: 'Release notes' }, { shortcutNumber: 2 })}
        />
      </SidebarProvider>
    )

    expect(screen.getByRole('button', { name: 'More actions' })).not.toHaveAttribute(
      'data-ink-host'
    )
    expect(screen.getByText('⌘ 2')).not.toHaveAttribute('data-ink-host')
  })
})
