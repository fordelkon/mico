import type { ChatResponseSlice } from '@renderer/hooks/chat'
import { FOLLOW_UP_TEXT_LIMIT, type FollowUp } from '@shared/ipc/schemas/follow-ups'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { FollowUpPanel } from './follow-up-panel'

type Queue = NonNullable<ChatResponseSlice['followUps']>

function createQueue(overrides: Partial<Queue> = {}): Queue {
  return {
    items: [
      { id: 'fu-1', text: 'First queued prompt' },
      { id: 'fu-2', text: 'Second queued prompt' }
    ],
    paused: false,
    busy: false,
    add: vi.fn<Queue['add']>().mockResolvedValue(true),
    edit: vi.fn<Queue['edit']>(),
    save: vi.fn<Queue['save']>().mockResolvedValue(undefined),
    remove: vi.fn<Queue['remove']>().mockResolvedValue(undefined),
    swap: vi.fn<Queue['swap']>().mockResolvedValue(undefined),
    setPaused: vi.fn<Queue['setPaused']>(),
    refresh: vi.fn<Queue['refresh']>().mockResolvedValue(undefined),
    ...overrides
  }
}

function StatefulFollowUpHarness({
  initialItems,
  initialPaused = false,
  disabled = false,
  onSave,
  onSwap,
  onRemove,
  onSetPaused
}: {
  initialItems: FollowUp[]
  initialPaused?: boolean
  disabled?: boolean
  onSave?: (id: string, text: string) => void
  onSwap?: (firstId: string, secondId: string) => void
  onRemove?: (id: string) => void
  onSetPaused?: (paused: boolean) => void
}): React.JSX.Element {
  const [items, setItems] = React.useState(initialItems)
  const [paused, setPaused] = React.useState(initialPaused)
  const [editingId, setEditingId] = React.useState<string | undefined>()

  const queue: Queue = {
    items,
    paused,
    busy: false,
    editingId,
    add: vi.fn<Queue['add']>().mockResolvedValue(true),
    edit: (id) => setEditingId(id),
    save: async (id, text) => {
      onSave?.(id, text)
      setItems((prev) => prev.map((item) => (item.id === id ? { ...item, text } : item)))
      setEditingId(undefined)
    },
    remove: async (id) => {
      onRemove?.(id)
      setItems((prev) => prev.filter((item) => item.id !== id))
    },
    swap: async (firstId, secondId) => {
      onSwap?.(firstId, secondId)
      setItems((prev) => {
        const next = [...prev]
        const firstIndex = next.findIndex((item) => item.id === firstId)
        const secondIndex = next.findIndex((item) => item.id === secondId)
        if (firstIndex === -1 || secondIndex === -1) return prev
        ;[next[firstIndex], next[secondIndex]] = [next[secondIndex], next[firstIndex]]
        return next
      })
    },
    setPaused: (next) => {
      onSetPaused?.(next)
      setPaused(next)
    },
    refresh: vi.fn<Queue['refresh']>().mockResolvedValue(undefined)
  }

  return <FollowUpPanel queue={queue} disabled={disabled} />
}

describe('FollowUpPanel', () => {
  it('user has no queued follow-ups when idle without errors, then the panel stays hidden', () => {
    const { container } = render(
      <FollowUpPanel queue={createQueue({ items: [] })} disabled={false} />
    )

    expect(container.firstChild).toBeNull()
  })

  it('user views queued messages when collapsing the panel or expanding a preview, then full multiline content toggles cleanly', async () => {
    const user = userEvent.setup()
    const longBody = 'Line one of a queued request\nLine two with hidden detail'
    render(
      <FollowUpPanel
        queue={createQueue({
          items: [
            { id: 'fu-1', text: longBody },
            { id: 'fu-2', text: 'Second item' }
          ]
        })}
        disabled={false}
      />
    )

    const region = screen.getByRole('region', { name: 'Follow-up queue' })
    expect(within(region).getByRole('status')).toHaveTextContent('Up next2 queued')

    const previewButton = screen.getByRole('button', { name: 'Preview message 1' })
    expect(previewButton).toHaveTextContent('Line one of a queued request…')
    expect(previewButton).toHaveAttribute('aria-expanded', 'false')
    const staticPreviewButton = screen.getByRole('button', { name: 'Preview message 2' })
    expect(staticPreviewButton).not.toHaveAttribute('aria-expanded')
    expect(staticPreviewButton).toHaveClass('active:scale-100')
    expect(screen.queryByText(/Line two with hidden detail/)).not.toBeInTheDocument()

    await user.click(previewButton)
    expect(previewButton).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(/Line two with hidden detail/)).toBeVisible()

    await user.click(previewButton)
    expect(previewButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(/Line two with hidden detail/)).not.toBeInTheDocument()

    const collapseButton = screen.getByRole('button', { name: 'Collapse queue' })
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true')
    await user.click(collapseButton)
    expect(screen.getByRole('button', { name: 'Expand queue' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(region.querySelector('ol')).toHaveAttribute('hidden')

    await user.click(screen.getByRole('button', { name: 'Expand queue' }))
    expect(region.querySelector('ol')).not.toHaveAttribute('hidden')
  })

  it('user edits a queued message when saving or cancelling with Escape, then focus returns without a stuck tooltip', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn<(id: string, text: string) => void>()

    render(
      <StatefulFollowUpHarness
        initialItems={[{ id: 'fu-1', text: 'Original task' }]}
        onSave={onSave}
      />
    )

    expect(screen.queryByRole('button', { name: /Move message/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Preview message 1' })).not.toHaveAttribute(
      'aria-keyshortcuts'
    )

    await user.click(screen.getByRole('button', { name: 'Edit message 1' }))
    expect(screen.getByRole('status')).toHaveTextContent('Editing queue')
    expect(screen.getByRole('button', { name: 'Collapse queue' })).toBeDisabled()
    const editor = screen.getByRole('textbox', { name: 'Edit follow-up' })
    expect(editor).toHaveFocus()
    expect(screen.queryByText('Delivery resumes after editing.')).not.toBeInTheDocument()

    // IME composition must not cancel or save prematurely.
    fireEvent.keyDown(editor, { key: 'Escape', keyCode: 229 })
    expect(screen.getByRole('textbox', { name: 'Edit follow-up' })).toBeVisible()

    await user.keyboard('{Escape}')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Edit message 1' })).toHaveFocus()
    )
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Edit message 1' }))
    const activeEditor = screen.getByRole('textbox', { name: 'Edit follow-up' })
    await user.clear(activeEditor)
    await user.type(activeEditor, 'Updated via shortcut')
    fireEvent.keyDown(activeEditor, { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(onSave).toHaveBeenCalledWith('fu-1', 'Updated via shortcut'))
    expect(screen.getByText('Updated via shortcut')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Edit message 1' }))
    const secondEditor = screen.getByRole('textbox', { name: 'Edit follow-up' })
    await user.clear(secondEditor)
    await user.type(secondEditor, 'Saved via button')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(onSave).toHaveBeenLastCalledWith('fu-1', 'Saved via button')
    expect(screen.getByText('Saved via button')).toBeVisible()
  })

  it('user enters invalid drafts in the queue editor when editing, then empty, oversized, and local commands block saving', async () => {
    const user = userEvent.setup()
    const save = vi.fn<Queue['save']>().mockResolvedValue(undefined)
    const edit = vi.fn<Queue['edit']>()

    render(
      <FollowUpPanel
        queue={createQueue({
          items: [{ id: 'fu-1', text: 'Valid draft' }],
          editingId: 'fu-1',
          paused: true,
          save,
          edit
        })}
        disabled={false}
      />
    )

    const editor = screen.getByRole('textbox', { name: 'Edit follow-up' })
    const saveButton = screen.getByRole('button', { name: 'Save' })
    expect(editor).not.toHaveAttribute('aria-describedby')
    expect(saveButton).toBeEnabled()

    fireEvent.change(editor, { target: { value: '   ' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a message or cancel this edit.')
    expect(saveButton).toBeDisabled()

    fireEvent.change(editor, { target: { value: '/context' } })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Use /context in the message box to inspect this reply.'
    )
    expect(saveButton).toBeDisabled()

    fireEvent.change(editor, { target: { value: '/compact' } })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Use /compact in the message box after this reply.'
    )
    expect(saveButton).toBeDisabled()

    fireEvent.change(editor, { target: { value: 'x'.repeat(FOLLOW_UP_TEXT_LIMIT + 5) } })
    expect(screen.getByRole('alert')).toHaveTextContent('Shorten the message by 5 characters.')
    expect(saveButton).toBeDisabled()

    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true })
    expect(save).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(edit).toHaveBeenCalledWith()
  })

  it('user reorders queued messages when clicking move buttons or pressing Alt+Arrow keys, then order swaps and focus tracks the item', async () => {
    const user = userEvent.setup()
    const onSwap = vi.fn<(firstId: string, secondId: string) => void>()

    render(
      <StatefulFollowUpHarness
        initialItems={[
          { id: 'fu-1', text: 'First task' },
          { id: 'fu-2', text: 'Second task' }
        ]}
        onSwap={onSwap}
      />
    )

    expect(screen.getByRole('button', { name: 'Move message 1 up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move message 2 down' })).toBeDisabled()

    const moveUpSecond = screen.getByRole('button', { name: 'Move message 2 up' })
    moveUpSecond.focus()
    await user.click(moveUpSecond)
    expect(onSwap).toHaveBeenLastCalledWith('fu-1', 'fu-2')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Preview message 1' })).toHaveFocus()
    )
    expect(screen.getByRole('button', { name: 'Preview message 1' })).toHaveTextContent(
      'Second task'
    )

    const firstPreview = screen.getByRole('button', { name: 'Preview message 1' })
    // Extra modifiers or out-of-bounds moves are ignored.
    fireEvent.keyDown(firstPreview, { key: 'ArrowDown', altKey: true, shiftKey: true })
    fireEvent.keyDown(firstPreview, { key: 'ArrowUp', altKey: true })
    expect(onSwap).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(firstPreview, { key: 'ArrowDown', altKey: true })
    expect(onSwap).toHaveBeenLastCalledWith('fu-2', 'fu-1')
    expect(screen.getByRole('button', { name: 'Preview message 1' })).toHaveTextContent(
      'First task'
    )

    const secondPreview = screen.getByRole('button', { name: 'Preview message 2' })
    fireEvent.keyDown(secondPreview, { key: 'ArrowUp', altKey: true })
    expect(onSwap).toHaveBeenLastCalledWith('fu-1', 'fu-2')
  })

  it('user pauses, resumes, removes, or recovers an errored queue when managing delivery, then controls reflect busy and error states', async () => {
    const user = userEvent.setup()
    const setPaused = vi.fn<Queue['setPaused']>()
    const remove = vi.fn<Queue['remove']>().mockResolvedValue(undefined)
    const refresh = vi.fn<Queue['refresh']>().mockResolvedValue(undefined)

    const { rerender } = render(
      <FollowUpPanel queue={createQueue({ setPaused, remove, refresh })} disabled={false} />
    )

    await user.click(screen.getByRole('button', { name: 'Pause queue' }))
    expect(setPaused).toHaveBeenCalledWith(true)

    await user.click(screen.getByRole('button', { name: 'Remove message 1' }))
    expect(remove).toHaveBeenCalledWith('fu-1')

    rerender(<FollowUpPanel queue={createQueue({ paused: true, setPaused })} disabled={true} />)
    expect(screen.getByRole('status')).toHaveTextContent('Queue paused')
    expect(screen.getByRole('button', { name: 'Resume queue' })).toBeDisabled()

    rerender(<FollowUpPanel queue={createQueue({ paused: true, setPaused })} disabled={false} />)
    await user.click(screen.getByRole('button', { name: 'Resume queue' }))
    expect(setPaused).toHaveBeenCalledWith(false)

    rerender(<FollowUpPanel queue={createQueue({ busy: true })} disabled={false} />)
    expect(screen.getByRole('status')).toHaveTextContent('Updating queue…')
    expect(screen.getByRole('button', { name: 'Edit message 1' })).toBeDisabled()

    rerender(
      <FollowUpPanel
        queue={createQueue({ items: [], error: 'Queue sync failed.', refresh })}
        disabled={false}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Queue sync failed.')
    expect(screen.getByRole('button', { name: 'Collapse queue' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Refresh queue' }))
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('user views queued follow-ups when an approval compacts the panel, then it collapses to one line and remains expandable', async () => {
    const user = userEvent.setup()
    render(<FollowUpPanel compact queue={createQueue()} disabled={false} />)

    const region = screen.getByRole('region', { name: 'Follow-up queue' })
    expect(within(region).getByRole('status')).toHaveTextContent('Up next· 2 queued')
    expect(region.querySelector('ol')).toHaveAttribute('hidden')

    await user.click(screen.getByRole('button', { name: 'Expand queue' }))
    expect(region.querySelector('ol')).not.toHaveAttribute('hidden')
  })
})
