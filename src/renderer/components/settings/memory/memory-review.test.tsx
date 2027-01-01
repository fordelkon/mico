import { resetWorkspaceStoreForTests } from '@renderer/stores'
import type {
  MemoryItem,
  MemoryResult,
  MemorySource,
  MemorySourceRequest,
  ParsedMemoryRequest
} from '@shared/ipc/schemas/memory'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { MemorySettings } from './memory-settings'

beforeEach(() => {
  resetWorkspaceStoreForTests()
})

const settings = { automatic: true, project: true, fileReminders: true, topics: 3 }
const note: MemoryItem = {
  scope: 'project',
  key: 'build',
  summary: 'Build command',
  category: 'project',
  content: 'Use pnpm build',
  revision: 3,
  updatedAt: 1712966400000,
  provenance: { sourceKind: 'assistant', sourceSessionId: 'session-1', sourceEventSeq: 7 },
  sourceQuote: 'Use pnpm',
  taintLevel: 'untrusted_context',
  evidence: [{ filePath: 'scripts/build.ts', symbol: 'compile', gitBranch: 'main' }]
}

function page(records: MemoryItem[], hasMore = false, offset = 0): MemoryResult {
  return {
    kind: 'page',
    records,
    settings,
    totalCount: records.length,
    scopeCounts: { user: 0, project: records.length },
    offset,
    limit: 15,
    hasMore
  }
}

function openCatalog(manage: (request: ParsedMemoryRequest) => Promise<MemoryResult>) {
  const source = vi.fn<(request: MemorySourceRequest) => Promise<MemorySource | null>>()
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      memory: { manage, source },
      workspaces: {
        list: async () => [
          { id: 'repo', name: 'App', rootPath: '/repo', isDefault: true, available: true }
        ]
      }
    }
  })
  render(<MemorySettings />)
  return { user: userEvent.setup(), source }
}

it('user corrects long memory rules when saving, then every clause survives and only valid limits reach storage', async () => {
  const manage = vi.fn<(request: ParsedMemoryRequest) => Promise<MemoryResult>>(async () =>
    page([note])
  )
  const { user } = openCatalog(manage)
  await user.click(await screen.findByRole('button', { name: 'Edit Build command' }))
  const dialog = within(screen.getByRole('dialog'))
  const conditions = dialog.getByLabelText(/^Conditions/)
  const exceptions = dialog.getByLabelText(/^Exceptions/)
  const save = dialog.getByRole('button', { name: 'Save memory' })
  const clauses = Array.from({ length: 9 }, (_, i) => 'condition ' + i)
  const long = 'x'.repeat(201)
  fireEvent.change(conditions, { target: { value: clauses.join('\n') } })
  fireEvent.change(exceptions, { target: { value: long } })
  expect(conditions).toHaveValue(clauses.join('\n'))
  expect(exceptions).toHaveValue(long)
  expect(conditions).toHaveAccessibleDescription(/at most 8/)
  expect(exceptions).toHaveAccessibleDescription(/200 characters/)
  expect(save).toBeDisabled()
  fireEvent.change(conditions, { target: { value: clauses.slice(0, 8).join('\n') } })
  expect(save).toBeDisabled()
  fireEvent.change(exceptions, { target: { value: long.slice(0, 200) } })
  await user.click(save)
  expect(manage).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'save',
      conditions: clauses.slice(0, 8),
      exceptions: [long.slice(0, 200)]
    })
  )
})

it('user resets details when editing a strict rule, then the saved request clears its type and enforcement', async () => {
  const manage = vi.fn<(request: ParsedMemoryRequest) => Promise<MemoryResult>>(async () =>
    page([
      {
        ...note,
        knowledgeClass: 'constraint',
        enforcement: 'hard_guardrail',
        conditions: ['Filing a release']
      }
    ])
  )
  const { user } = openCatalog(manage)
  await user.click(await screen.findByRole('button', { name: 'Edit Build command' }))
  await user.click(screen.getByRole('button', { name: 'Reset details' }))
  await user.click(screen.getByRole('button', { name: 'Save memory' }))
  expect(manage).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'save',
      knowledgeClass: null,
      enforcement: null,
      conditions: []
    })
  )
})

it('user reviews an assistant memory when a quote differs, then the original turn is loaded on demand and kept distinct', async () => {
  const { user, source } = openCatalog(async () => page([note]))
  source.mockResolvedValueOnce({
    sessionTitle: 'Build discussion',
    turnOrdinal: 2,
    recordedAt: 1712966400000,
    excerpt: 'Build it with yarn.',
    truncated: false,
    quoteMatched: false
  })
  await user.click(await screen.findByRole('button', { name: 'Edit Build command' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(source).not.toHaveBeenCalled()
  expect(dialog.getByText(/untrusted context/i)).toBeVisible()
  expect(dialog.getByText('scripts/build.ts#compile')).toBeVisible()
  await user.click(dialog.getByRole('button', { name: 'View original message' }))
  expect(await dialog.findByText('Build it with yarn.')).toBeVisible()
  expect(dialog.getByText(/quote was not found/i)).toBeVisible()
  expect(source).toHaveBeenCalledWith({
    projectId: 'repo',
    scope: 'project',
    key: 'build',
    revision: 3
  })
})

it('user compares a past version when history changes, then restore checks the last reviewed revision and keeps the conflict visible', async () => {
  const { user, source } = openCatalog(async (request) => {
    if (request.action === 'history')
      return {
        kind: 'history',
        key: 'build',
        scope: 'project',
        currentRevision: 4,
        versions: [
          {
            ...note,
            revision: 4,
            content: 'Use the new builder',
            commitSeq: 8,
            recordedAt: 1712966401000,
            supersededAt: null
          },
          { ...note, commitSeq: 7, recordedAt: 1712966400000, supersededAt: 1712966401000 }
        ]
      }
    if (request.action === 'rollback') {
      if (request.expectedRevision !== 4 || request.targetRevision !== 3)
        throw new Error('Stale restore request')
      throw new Error('A newer version was saved. Refresh and retry.')
    }
    return page([note])
  })
  source.mockResolvedValueOnce(null)
  await user.click(await screen.findByRole('button', { name: 'History for Build command' }))
  const dialog = within(screen.getByRole('dialog'))
  await user.click(await dialog.findByRole('button', { name: 'Compare version 3' }))
  const comparison = within(dialog.getByRole('region', { name: 'Compare versions 3 and 4' }))
  expect(comparison.getByText('Use the new builder')).toBeVisible()
  expect(comparison.getByText('Use pnpm build')).toBeVisible()
  await user.click(comparison.getAllByRole('button', { name: 'View original message' })[0])
  expect(await comparison.findByText(/original message is unavailable/i)).toBeVisible()
  expect(source).toHaveBeenCalledWith({
    projectId: 'repo',
    scope: 'project',
    key: 'build',
    revision: 3
  })
  await user.click(comparison.getByRole('button', { name: 'Restore version 3' }))
  expect(await dialog.findByText('A newer version was saved. Refresh and retry.')).toBeVisible()
  expect(comparison.getByText('Use pnpm build')).toBeVisible()
})

it('user reviews an older memory when only its session was recorded, then the quote stays unverified', async () => {
  const { user, source } = openCatalog(async () =>
    page([{ ...note, provenance: { sourceSessionId: 'legacy', sourceKind: 'assistant' } }])
  )
  await user.click(await screen.findByRole('button', { name: 'Edit Build command' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText(/No original message is linked/)).toBeVisible()
  expect(dialog.getByText(/Session legacy/)).toBeVisible()
  expect(dialog.queryByRole('button', { name: 'View original message' })).toBeNull()
  expect(source).not.toHaveBeenCalled()
})

it('user tests recall when a memory has conditions and exceptions, then the preview shows both and its source', async () => {
  const { user } = openCatalog(async (request) =>
    request.action === 'preview'
      ? {
          kind: 'preview',
          settings,
          preview: [
            {
              scope: 'project',
              key: 'build',
              category: 'project',
              summary: 'Build command',
              revision: 3,
              sourceKind: 'assistant',
              hasSource: true,
              hasEvidence: true,
              driftState: 'changed',
              verificationState: 'unverified',
              conditions: ['Preparing a release'],
              exceptions: ['Preview builds']
            }
          ]
        }
      : page([note])
  )
  await user.click(await screen.findByRole('tab', { name: 'Preferences' }))
  await user.click(screen.getByRole('button', { name: 'Test recall' }))
  expect(await screen.findByText(/Applies when · Preparing a release/)).toBeVisible()
  expect(screen.getByText(/Except · Preview builds/)).toBeVisible()
  expect(
    screen.getByText(
      /Saved by Mico · Version 3 · Source recorded · Files changed · Recorded status unverified/
    )
  ).toBeVisible()
})

it('user checks an outdated memory when the host returns a newer revision, then evidence cannot be marked fresh', async () => {
  const { user } = openCatalog(async (request) =>
    request.action === 'verify'
      ? {
          kind: 'verified',
          results: [{ key: note.key, scope: note.scope, revision: 4, driftState: 'fresh' }]
        }
      : page([note])
  )
  await user.click(await screen.findByRole('button', { name: 'Check linked files' }))
  expect(await screen.findByText(/1 changed or removed/)).toBeVisible()
  expect(screen.getByText('File unverified')).toBeVisible()
})

it('user verifies four loaded pages when some files cannot be checked, then no entries are dropped or labeled fresh', async () => {
  const list = Array.from({ length: 52 }, (_, i) => ({
    ...note,
    key: 'item-' + i,
    summary: 'Note ' + i
  }))
  const { user } = openCatalog(async (request) => {
    if (request.action === 'list') {
      const end = request.offset + request.limit
      return page(list.slice(request.offset, end), end < list.length, request.offset)
    }
    if (request.action === 'verify')
      return {
        kind: 'verified',
        results: request.targets.map((target) => ({
          ...target,
          driftState:
            target.key === 'item-51' ? 'missing' : target.key === 'item-2' ? 'unverified' : 'fresh'
        }))
      }
    throw new Error('Unexpected request')
  })
  for (let i = 0; i < 3; i++)
    await user.click(await screen.findByRole('button', { name: 'Show more' }))
  await user.click(screen.getByRole('button', { name: 'Check linked files' }))
  expect(await screen.findByText(/Checked 52 linked memories/)).toHaveTextContent('1 unverified')
  expect(screen.getByText('Missing file')).toBeVisible()
})

it('user changes filters when loading more memories, then a late page cannot append unrelated results', async () => {
  const late = Promise.withResolvers<MemoryResult>()
  const { user } = openCatalog(async (request) => {
    if (request.action !== 'list') throw new Error('Unexpected request')
    if (request.offset) return late.promise
    return request.pinnedOnly
      ? page([{ ...note, summary: 'Pinned note', pinned: true }])
      : page([note], true)
  })
  await user.click(await screen.findByRole('button', { name: 'Show more' }))
  await user.click(screen.getByRole('button', { name: 'Pinned' }))
  expect(await screen.findByText('Pinned note')).toBeVisible()
  await act(async () =>
    late.resolve(page([{ ...note, key: 'stale', summary: 'Unrelated note' }], false, 1))
  )
  expect(screen.queryByText('Unrelated note')).toBeNull()
})

it('user refreshes a memory when verification is pending, then a stale file warning cannot cross revisions', async () => {
  const late = Promise.withResolvers<MemoryResult>()
  let revision = 3
  const { user } = openCatalog(async (request) => {
    if (request.action === 'verify') return late.promise
    return page([{ ...note, summary: 'Revision ' + revision, revision }])
  })
  await user.click(await screen.findByRole('button', { name: 'Check linked files' }))
  revision++
  await user.click(screen.getByRole('button', { name: 'Refresh memories' }))
  expect(await screen.findByText('Revision 4')).toBeVisible()
  await act(async () =>
    late.resolve({
      kind: 'verified',
      results: [{ scope: 'project', key: 'build', driftState: 'missing' }]
    })
  )
  expect(screen.queryByText('Missing file')).toBeNull()
})
