import { FollowUpPanel } from '@renderer/components/chat/composer/follow-up-panel'
import { stubWindowApi } from '@renderer/test/window-api'
import type { SessionsAPI } from '@shared/ipc/contracts'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { FollowUpQueue } from './follow-up-queue'

describe('Follow-up edits', () => {
  it('user changes chats when editing a follow-up, then the unsaved text survives until Save or Cancel', async () => {
    const user = userEvent.setup()
    const followUps = vi
      .fn<SessionsAPI['followUps']>()
      .mockResolvedValue([{ id: 'item', text: 'Revised' }])
    stubWindowApi({ sessions: { followUps } })
    const queue = new FollowUpQueue('chat-a', [{ id: 'item', text: 'Original' }], () => {})
    const other = new FollowUpQueue('chat-b', [{ id: 'item', text: 'Other' }], () => {})
    const panel = (queue: FollowUpQueue, key: string) => (
      <FollowUpPanel key={key} queue={queue.snapshot()} disabled={false} />
    )
    queue.snapshot().edit('item')
    other.snapshot().edit('item')
    const { rerender } = render(panel(queue, 'chat-a'))
    await user.clear(screen.getByRole('textbox'))
    await user.type(screen.getByRole('textbox'), 'Revised')
    rerender(panel(other, 'chat-b'))
    expect(screen.getByRole('textbox')).toHaveValue('Other')
    await user.type(screen.getByRole('textbox'), ' changed')
    await user.keyboard('{Escape}')
    other.snapshot().edit('item')
    rerender(panel(queue, 'chat-a'))
    expect(screen.getByRole('textbox')).toHaveValue('Revised')
    expect(followUps).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(followUps).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'chat-a',
      action: 'edit',
      id: 'item',
      text: 'Revised'
    })
    rerender(panel(other, 'chat-b'))
    expect(screen.getByRole('textbox')).toHaveValue('Other')
  })
})
