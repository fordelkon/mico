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

it('user creates a memory when catalog is empty, then unified empty state shows and key auto-derives without clobbering category', async () => {
  const user = userEvent.setup()
  const manage = vi.fn<(request: ParsedMemoryRequest) => Promise<MemoryResult>>(async () => ({
    kind: 'page',
    records: [],
    settings: { automatic: true, project: true, fileReminders: true, topics: 3 },
    totalCount: 0,
    scopeCounts: { user: 0, project: 0 },
    offset: 0,
    limit: 15,
    hasMore: false
  }))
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

  expect(await screen.findByText('No memories yet')).toBeVisible()
  expect(screen.queryByText('No user memories yet')).not.toBeInTheDocument()
  expect(screen.queryByText('No project memories yet')).not.toBeInTheDocument()

  await user.click(screen.getAllByRole('button', { name: 'Add memory' })[0])
  const dialog = within(screen.getByRole('dialog'))

  await user.click(dialog.getByRole('button', { name: 'Category' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'Feedback' }))
  await user.click(dialog.getByRole('button', { name: 'Scope' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'App' }))
  expect(dialog.getByRole('button', { name: 'Category' })).toHaveTextContent('Feedback')

  await user.type(dialog.getByLabelText('Summary'), 'Use pnpm workspace')
  expect(dialog.getByLabelText('Key')).toHaveValue('use-pnpm-workspace')

  await user.clear(dialog.getByLabelText('Key'))
  await user.type(dialog.getByLabelText('Key'), 'pkg-mgr')
  await user.type(dialog.getByLabelText('Summary'), ' only')
  expect(dialog.getByLabelText('Key')).toHaveValue('pkg-mgr')
})
