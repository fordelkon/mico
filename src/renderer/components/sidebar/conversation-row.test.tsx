import type { SubagentRunRecord } from '@mico/protocol'
import { SidebarProvider } from '@mico/ui'
import { applySubagentEvent, resetSubagentStoreForTests } from '@renderer/stores'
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
    onRequestDelete: vi.fn<RowProps['onRequestDelete']>(),
    onRenameConversation: vi.fn<RowProps['onRenameConversation']>(async () => {}),
    onSelectConversation: vi.fn<RowProps['onSelectConversation']>(),
    selected: false,
    ...overrides
  }
}

afterEach(() => {
  resetSubagentStoreForTests()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('ConversationRow', () => {
  it.each([
    { state: 'idle', compacting: false, hint: '' },
    { state: 'compacting', compacting: true, hint: 'Unavailable while compacting' }
  ])(
    'user opens both menus when $state, then only compaction blocks deletion',
    async ({ compacting, hint }) => {
      const user = userEvent.setup()
      const conversation = { id: 'conversation-1', title: 'Design notes' }
      render(
        <SidebarProvider>
          <ConversationRow {...rowProps(conversation, { isCompacting: compacting })} />
        </SidebarProvider>
      )

      const checkActions = async (): Promise<void> => {
        expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeVisible()
        const remove = screen.getByRole('menuitem', { name: 'Delete' })
        expect(remove.getAttribute('aria-disabled') === 'true').toBe(compacting)
        expect(remove).toHaveAccessibleDescription(hint)
        const hints = screen.queryAllByText('Unavailable while compacting')
        expect(hints).toHaveLength(compacting ? 1 : 0)
        for (const message of hints) expect(message).toBeVisible()
        expect(screen.queryByRole('menuitem', { name: 'Compact context' })).not.toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Cancel summary' })).not.toBeInTheDocument()
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      }

      await user.click(screen.getByRole('button', { name: 'More actions' }))
      await checkActions()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      fireEvent.contextMenu(screen.getByRole('button', { name: 'Design notes' }))
      await checkActions()
    }
  )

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

  it('user presses Enter and Escape while composing when renaming, then the draft stays open', async () => {
    const rename = vi.fn<RowProps['onRenameConversation']>(async () => {})
    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps(
            { id: 'conversation-1', title: 'Design notes' },
            { onRenameConversation: rename }
          )}
        />
      </SidebarProvider>
    )
    fireEvent.keyDown(screen.getByRole('button', { name: 'Design notes' }), { key: 'F2' })
    const input = screen.getByRole('textbox', { name: 'Conversation title' })
    fireEvent.change(input, { target: { value: 'New notes' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('New notes')
    expect(rename).not.toHaveBeenCalled()
  })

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

  it('user leaves a worker running when the reply ends, then sees its status and can use the menu', async () => {
    const user = userEvent.setup()
    const conversation = { id: 'session', title: 'Design notes' }
    const run: SubagentRunRecord = {
      sessionId: conversation.id,
      runId: 'run',
      workerId: 'worker',
      role: 'explorer',
      task: 'Review notes',
      state: 'running',
      contextMode: 'isolated',
      isolationMode: 'shared-readonly',
      sandboxMode: 'read-only',
      approvalMode: 'ask',
      delegationDepth: 1,
      budget: {
        stepsUsed: 1,
        maxSteps: 4,
        toolCallsUsed: 1,
        maxToolCalls: 8,
        inputTokensUsed: 200,
        maxInputTokens: 1000,
        elapsedMs: 1000,
        timeoutMs: 120000
      },
      usage: {
        inputTokens: 200,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 40,
        reasoningTokens: 0,
        totalTokens: 240,
        stepsWithUsage: 1
      },
      createdAt: 1000,
      updatedAt: 2000
    }
    const view = (awaitingApproval: boolean, selected = false) => (
      <SidebarProvider>
        <ConversationRow {...rowProps(conversation, { awaitingApproval, selected })} />
      </SidebarProvider>
    )
    const { rerender } = render(view(false))
    act(() => applySubagentEvent({ type: 'subagent.upsert', sessionId: conversation.id, run }))
    expect(screen.getByRole('status', { name: 'Agent running in Design notes' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitem', { name: 'Delete' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    )
    await user.keyboard('{Escape}')
    rerender(view(true))
    expect(screen.getByRole('status', { name: 'Approval needed in Design notes' })).toBeVisible()
    expect(
      screen.queryByRole('status', { name: 'Agent running in Design notes' })
    ).not.toBeInTheDocument()
    rerender(view(false, true))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    rerender(view(false))
    expect(screen.getByRole('status', { name: 'Agent running in Design notes' })).toBeVisible()
    act(() =>
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: conversation.id,
        run: { ...run, state: 'waiting_parent', updatedAt: 2500 }
      })
    )
    expect(
      screen.getByRole('status', { name: 'Agent waiting for reply in Design notes' })
    ).toBeVisible()
    act(() =>
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: conversation.id,
        run: { ...run, state: 'completed', updatedAt: 3000 }
      })
    )
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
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

  it('user requests deletion when opening row actions, then the list can confirm the exact chat', async () => {
    const user = userEvent.setup()
    const onRequestDelete = vi.fn<RowProps['onRequestDelete']>()
    const conversation = { id: 'conversation-1', title: 'Design notes' }
    render(
      <SidebarProvider>
        <ConversationRow {...rowProps(conversation, { onRequestDelete })} />
      </SidebarProvider>
    )
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    expect(onRequestDelete).toHaveBeenCalledWith(conversation)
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

  it('user views a chat when approval is pending, then the trailing warning indicator keeps titles aligned without ink overlays', () => {
    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps(
            { id: 'conversation-1', title: 'Deploy pipeline' },
            { awaitingApproval: true }
          )}
        />
      </SidebarProvider>
    )

    const rowButton = screen.getByRole('button', { name: 'Deploy pipeline' })
    const approval = screen.getByRole('status', { name: 'Approval needed in Deploy pipeline' })
    expect(rowButton).toHaveAccessibleDescription('Approval needed')
    expect(rowButton).toContainElement(approval)
    expect(rowButton.firstElementChild).toHaveClass('conversation-row__title')
    expect(approval.closest('.conversation-row__approval-slot')).not.toBeNull()
    expect(approval).toHaveAttribute('data-variant', 'warning')
    expect(approval).not.toHaveAttribute('data-ink-host')
  })

  it('user holds Alt when previewing shortcuts on Windows, then row reserves trailing clearance for Alt shortcut chips', () => {
    vi.stubGlobal('api', { windowControls: { platform: 'win32' } })

    render(
      <SidebarProvider>
        <ConversationRow
          {...rowProps({ id: 'conversation-1', title: 'Release notes' }, { shortcutNumber: 2 })}
        />
      </SidebarProvider>
    )

    const rowButton = screen.getByRole('button', { name: /Release notes/ })
    expect(screen.getByText('Alt 2')).toBeVisible()
    expect(rowButton.className).toContain('pr-12')
  })
})
