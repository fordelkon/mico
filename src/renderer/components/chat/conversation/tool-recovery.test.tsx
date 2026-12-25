import { stubWindowApi } from '@renderer/test/window-api'
import type { SessionsAPI } from '@shared/ipc/contracts'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { ToolRecovery } from './tool-recovery'

it('user verifies an interrupted tool when retry is blocked, then only an explicit outcome with evidence unlocks recovery', async () => {
  const user = userEvent.setup()
  const toolRecovery = vi
    .fn<SessionsAPI['toolRecovery']>()
    .mockResolvedValueOnce({
      next: {
        runId: 'run',
        stepIndex: 2,
        toolCallId: 'call',
        toolName: 'Write',
        argumentsPreview: '{"file_path":"a.md"}',
        truncated: false,
        startedAt: 1,
        remaining: 1
      }
    })
    .mockResolvedValueOnce({ next: null })
  stubWindowApi({ sessions: { toolRecovery } })
  const resolved = vi.fn<() => void>()
  render(<ToolRecovery sessionId="session" onResolved={resolved} />)
  await user.click(screen.getByRole('button', { name: 'Review tool outcome' }))
  expect(await screen.findByText(/a\.md/)).toBeVisible()
  const confirm = screen.getByRole('button', { name: 'Confirm outcome' })
  expect(confirm).toBeDisabled()
  await user.click(screen.getByRole('radio', { name: 'Completed' }))
  expect(confirm).toBeDisabled()
  await user.type(screen.getByRole('textbox', { name: 'Verification notes' }), 'Checked file')
  expect(resolved).not.toHaveBeenCalled()
  await user.click(confirm)
  expect(toolRecovery).toHaveBeenLastCalledWith({
    sessionId: 'session',
    action: 'confirm',
    runId: 'run',
    stepIndex: 2,
    toolCallId: 'call',
    outcome: 'completed',
    note: 'Checked file'
  })
  await waitFor(() => expect(resolved).toHaveBeenCalledOnce())
})
