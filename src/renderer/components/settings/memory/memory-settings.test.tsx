import type { MemoryResult, ParsedMemoryRequest } from '@shared/ipc/schemas/memory'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { MemorySettings } from './memory-settings'

it('user edits a project note when another revision exists, then the draft and error stay visible', async () => {
  const user = userEvent.setup()
  const manage = vi
    .fn<(request: ParsedMemoryRequest) => Promise<MemoryResult>>()
    .mockResolvedValueOnce({
      kind: 'page',
      records: [
        {
          scope: 'project',
          key: 'manager',
          category: 'project',
          summary: 'Use pnpm.',
          content: 'Install with pnpm.',
          revision: 4,
          updatedAt: 0
        }
      ],
      settings: { automatic: true, project: true, fileReminders: true, topics: 3 },
      totalCount: 1,
      scopeCounts: { user: 0, project: 1 },
      offset: 0,
      limit: 50,
      hasMore: false
    })
    .mockRejectedValueOnce(new Error('This memory changed. Refresh and retry.'))
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      workspaces: {
        list: async () => [
          { id: 'repo', name: 'App', rootPath: '/repo', isDefault: true, available: true }
        ]
      },
      memory: { manage }
    }
  })
  render(<MemorySettings />)
  await user.click(await screen.findByRole('button', { name: 'Edit Use pnpm.' }))
  const dialog = within(screen.getByRole('dialog'))
  const input = dialog.getByLabelText('Content')
  await user.type(input, ' Use the lockfile.')
  await user.click(dialog.getByRole('button', { name: 'Save memory' }))
  expect(await dialog.findByText('This memory changed. Refresh and retry.')).toBeVisible()
  expect(input).toHaveValue('Install with pnpm. Use the lockfile.')
  expect(manage).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'save',
      projectId: 'repo',
      scope: 'project',
      key: 'manager',
      expectedRevision: 4
    })
  )
})
