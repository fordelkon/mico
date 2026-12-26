import { resetWorkspaceStoreForTests } from '@renderer/stores'
import { stubWindowApi } from '@renderer/test/window-api'
import type { MemoryResult, ParsedMemoryRequest } from '@shared/ipc/schemas/memory'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { settingsDeepHits } from '../settings-catalog'
import { SettingsMain } from '../settings-main'
import { MemorySettings } from './memory-settings'

beforeEach(() => {
  resetWorkspaceStoreForTests()
})

it('user alternates recall and catalog search results when on Memory, then the right tab and controls are available', async () => {
  stubWindowApi({
    workspaces: { list: async () => [] },
    memory: {
      manage: async () => ({
        kind: 'page',
        records: [],
        settings: { automatic: true, project: true, fileReminders: true, topics: 3 },
        totalCount: 0,
        scopeCounts: { user: 0, project: 0 },
        offset: 0,
        limit: 15,
        hasMore: false
      })
    }
  })
  const { rerender } = render(
    <SettingsMain
      page="memory"
      target={settingsDeepHits.find((hit) => hit.id === 'memory-recall')}
    />
  )
  const recall = await screen.findByRole('switch', { name: 'Include memories in new turns' })
  expect(recall).toHaveFocus()
  expect(screen.getByRole('switch', { name: 'File-targeted reminders' })).toBeVisible()
  rerender(
    <SettingsMain
      page="memory"
      target={settingsDeepHits.find((hit) => hit.id === 'memory-catalog')}
    />
  )
  expect(screen.getByRole('tab', { name: 'Memories' })).toHaveFocus()
  expect(screen.getByText('No memories yet')).toBeVisible()
})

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
    .mockResolvedValueOnce({
      kind: 'history',
      key: 'manager',
      scope: 'project',
      currentRevision: 5,
      versions: [
        {
          category: 'project',
          revision: 5,
          commitSeq: 6,
          summary: 'Updated guidance',
          content: 'Check the package manager.',
          recordedAt: 1,
          supersededAt: null
        }
      ]
    })
    .mockRejectedValueOnce(new Error('Another change arrived.'))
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
  await user.click(dialog.getByRole('button', { name: 'Compare saved version' }))
  expect(await dialog.findByText('Check the package manager.')).toBeVisible()
  expect(input).toHaveValue('Install with pnpm. Use the lockfile.')
  expect(manage).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'history', limit: 1 }))
  await user.click(dialog.getByRole('button', { name: 'Save over version 5' }))
  expect(manage).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'save',
      expectedRevision: 5,
      content: 'Install with pnpm. Use the lockfile.'
    })
  )
  expect(await dialog.findByText('Another change arrived.')).toBeVisible()
  expect(input).toHaveValue('Install with pnpm. Use the lockfile.')
  expect(dialog.queryByText('Check the package manager.')).toBeNull()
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

  await user.click(screen.getByRole('button', { name: 'Add memory' }))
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

it('user types in memory search when browsing memories, then list IPC requests debounce cleanly', async () => {
  vi.useFakeTimers()
  try {
    const manage = vi.fn<(request: ParsedMemoryRequest) => Promise<MemoryResult>>(async () => ({
      kind: 'page',
      records: [
        {
          scope: 'user',
          key: 'editor',
          category: 'user',
          summary: 'Prefer Vim keybindings.',
          content: 'Use Vim motions.',
          revision: 1,
          updatedAt: 0
        }
      ],
      settings: { automatic: true, project: true, fileReminders: true, topics: 3 },
      totalCount: 1,
      scopeCounts: { user: 1, project: 0 },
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

    const { act, fireEvent } = await import('@testing-library/react')
    render(<MemorySettings />)
    await act(async () => {
      await vi.runAllTimersAsync()
    })
    await act(async () => {
      await vi.runAllTimersAsync()
    })
    expect(manage).toHaveBeenCalledTimes(1)

    const searchInput = screen.getByRole('textbox', { name: 'Search memories' })
    fireEvent.change(searchInput, { target: { value: 'v' } })
    fireEvent.change(searchInput, { target: { value: 'vi' } })
    fireEvent.change(searchInput, { target: { value: 'vim' } })

    expect(manage).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(manage).toHaveBeenCalledTimes(2)
    expect(manage).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'list', search: 'vim' })
    )
  } finally {
    vi.useRealTimers()
  }
})
