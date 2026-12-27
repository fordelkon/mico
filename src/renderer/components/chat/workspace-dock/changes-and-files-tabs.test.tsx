import type {
  WorkspaceFilePreview,
  WorkspaceFilePreviewRequest,
  WorkspaceFileTree,
  WorkspaceGitChanges,
  WorkspaceGitFileDiff,
  WorkspaceGitFileDiffRequest
} from '@shared/ipc/schemas/workspace-inspector'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { MicoUIMessage } from '../../../types/chat'
import { ChangesTab } from './changes-tab'
import { extractChatFileActivity, normalizeWorkspaceRelativePath } from './chat-file-activity'
import { FilesTab } from './files-tab'

const originalApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')

type DeferredPromise<T> = {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason: Error) => void
}

function createDeferred<T>(): DeferredPromise<T> {
  let resolvePromise: ((value: T) => void) | undefined
  let rejectPromise: ((reason: Error) => void) | undefined
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return {
    promise,
    resolve: (value: T) => resolvePromise?.(value),
    reject: (reason: Error) => rejectPromise?.(reason)
  }
}

type WorkspacesApiStub = {
  listFiles?: typeof window.api.workspaces.listFiles
  readFilePreview?: (request: WorkspaceFilePreviewRequest) => Promise<WorkspaceFilePreview>
  gitChanges?: (projectId: string) => Promise<WorkspaceGitChanges>
  gitFileDiff?: (request: WorkspaceGitFileDiffRequest) => Promise<WorkspaceGitFileDiff>
}

function installWorkspacesApi(workspaces: WorkspacesApiStub): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { workspaces }
  })
}

function createAssistantToolMessage(id: string, parts: MicoUIMessage['parts']): MicoUIMessage {
  return {
    id,
    role: 'assistant',
    parts
  }
}

afterEach(() => {
  if (originalApiDescriptor) {
    Object.defineProperty(window, 'api', originalApiDescriptor)
  } else {
    Reflect.deleteProperty(window, 'api')
  }
  vi.restoreAllMocks()
})

describe('chat-file-activity', () => {
  it('user reviews file activity when edits writes and reads touch normalized paths, then counts precedence and totals are accurate', () => {
    const messages: MicoUIMessage[] = [
      createAssistantToolMessage('msg-1', [
        {
          type: 'dynamic-tool',
          toolCallId: 'call-read-1',
          toolName: 'Read',
          state: 'output-available',
          input: { file_path: './src\\utils\\math.ts' },
          output: 'export const add = (a: number, b: number) => a + b'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-read-2',
          toolName: 'ReadFile',
          state: 'output-available',
          input: { path: ' README.md ' },
          output: '# Mico'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-write-1',
          toolName: 'Write',
          state: 'output-available',
          input: {
            file_path: './src/new-feature.ts',
            content: 'export const version = 1\nexport const enabled = true'
          },
          output: 'Created src/new-feature.ts'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-edit-1',
          toolName: 'Edit',
          state: 'output-available',
          input: {
            file_path: 'src/utils/math.ts',
            old_string: 'const a = 1\nconst b = 2',
            new_string: 'const a = 1\nconst b = 3\nconst c = 4'
          },
          output: 'Updated src/utils/math.ts'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-edit-2',
          toolName: 'Edit',
          state: 'output-error',
          input: {
            path: 'src/utils/math.ts',
            __micoPresentation: {
              type: 'edit',
              isTruncated: true,
              edits: [{ oldText: 'const c = 4', newText: 'const c = 5' }]
            }
          },
          errorText: 'Match not found'
        }
      ])
    ]

    const activity = extractChatFileActivity(messages)

    expect(activity.readPaths).toEqual(['src/utils/math.ts', 'README.md'])
    expect(activity.editedFiles).toHaveLength(2)

    const createdFile = activity.editedFiles[0]
    expect(createdFile.path).toBe('src/new-feature.ts')
    expect(createdFile.kind).toBe('created')
    expect(createdFile.language).toBe('ts')
    expect(createdFile.editCount).toBe(1)
    expect(createdFile.addedLines).toBe(2)
    expect(createdFile.removedLines).toBe(0)
    expect(createdFile.latestWriteContent).toBe(
      'export const version = 1\nexport const enabled = true'
    )
    expect(createdFile.hasFailure).toBe(false)

    const editedFile = activity.editedFiles[1]
    expect(editedFile.path).toBe('src/utils/math.ts')
    expect(editedFile.kind).toBe('edited')
    expect(editedFile.editCount).toBe(1)
    expect(editedFile.addedLines).toBe(2)
    expect(editedFile.removedLines).toBe(1)
    expect(editedFile.edits).toHaveLength(1)
    expect(editedFile.isTruncated).toBe(false)
    expect(editedFile.hasFailure).toBe(true)

    expect(activity.totalAdded).toBe(4)
    expect(activity.totalRemoved).toBe(1)
    expect(activity.touchedPaths.get('src/new-feature.ts')).toBe('created')
    expect(activity.touchedPaths.get('src/utils/math.ts')).toBe('edited')
    expect(activity.touchedPaths.get('README.md')).toBe('read')
  })

  it('user reviews changes when writes replace a file or fail, then only the replacement counts as an edit', () => {
    const activity = extractChatFileActivity([
      createAssistantToolMessage('message', [
        {
          type: 'dynamic-tool',
          toolCallId: 'failed',
          toolName: 'Write',
          state: 'output-error',
          input: { file_path: 'blocked.ts', content: 'ignored' },
          errorText: 'Access denied'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'replaced',
          toolName: 'Write',
          state: 'output-available',
          input: {
            path: 'existing.ts',
            __micoPresentation: {
              type: 'write',
              operation: 'replaced',
              content: 'new',
              isTruncated: false
            }
          },
          output: 'Replaced existing.ts.'
        }
      ])
    ])
    expect(activity.editedFiles).toMatchObject([
      { path: 'existing.ts', kind: 'edited', latestWriteContent: 'new' }
    ])
    expect(activity.totalAdded).toBe(0)
    expect(activity.touchedPaths.has('blocked.ts')).toBe(false)
  })

  it('user normalizes workspace paths when absolute paths lie inside project root, then relative paths strip root safely', () => {
    expect(normalizeWorkspaceRelativePath('/Users/me/repo/src/app.ts', '/Users/me/repo')).toBe(
      'src/app.ts'
    )
    expect(normalizeWorkspaceRelativePath('/Users/me/repo/./src/app.ts', '/Users/me/repo/')).toBe(
      'src/app.ts'
    )
    expect(
      normalizeWorkspaceRelativePath('C:\\Users\\Me\\Repo\\src\\App.tsx', 'c:/users/me/repo')
    ).toBe('src/App.tsx')
    expect(
      normalizeWorkspaceRelativePath('/Users/me/repo-other/src/app.ts', '/Users/me/repo')
    ).toBe('/Users/me/repo-other/src/app.ts')
    expect(normalizeWorkspaceRelativePath('  ././nested\\file.ts  ')).toBe('nested/file.ts')
  })
})

describe('ChangesTab', () => {
  it('user inspects chat changes when files were edited and created, then first file expands inline with jump and multiplier', async () => {
    const user = userEvent.setup()
    const onSelectFile = vi.fn<(relativePath: string) => void>()

    const messages: MicoUIMessage[] = [
      createAssistantToolMessage('msg-1', [
        {
          type: 'dynamic-tool',
          toolCallId: 'call-1',
          toolName: 'Edit',
          state: 'output-available',
          input: {
            file_path: '/Users/dev/mico/src/app.ts',
            old_string: 'const mode = "old"',
            new_string: 'const mode = "new"\nconst ready = true'
          },
          output: 'Updated'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-2',
          toolName: 'Edit',
          state: 'output-available',
          input: {
            file_path: 'src/app.ts',
            old_string: 'const ready = true',
            new_string: 'const ready = false'
          },
          output: 'Updated'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-3',
          toolName: 'Write',
          state: 'output-available',
          input: {
            file_path: 'src/helper.ts',
            content: 'export function greet(): string {\n  return "hi"\n}'
          },
          output: 'Created src/helper.ts.'
        }
      ])
    ]

    const { container } = render(
      <ChangesTab
        messages={messages}
        onSelectFile={onSelectFile}
        projectId="proj-1"
        projectRootPath="/Users/dev/mico"
      />
    )

    // Quiet single-line totals live in the top bar without a redundant summary card or Reveal button.
    const summaryTotals = screen.getByLabelText('2 files changed, 6 additions, 2 deletions')
    expect(summaryTotals).toHaveTextContent('+6')
    expect(summaryTotals).toHaveTextContent('-2')
    expect(screen.queryByRole('button', { name: 'Reveal workspace' })).not.toBeInTheDocument()
    expect(screen.getByText('×2')).toBeVisible()
    expect(container.textContent).not.toContain('·')

    // First file is expanded by default, showing flat inline diff without an outer card wrapper.
    const firstToggle = screen.getByRole('button', { name: /^app\.ts/ })
    expect(firstToggle).toHaveAttribute('aria-expanded', 'true')
    const diffRegion = screen.getByRole('region', { name: 'File diff for src/app.ts' })
    expect(diffRegion).toHaveTextContent('const ready = true')

    // Second file starts collapsed and expands on click to show borderless WorkspaceCodeViewer.
    const secondToggle = screen.getByRole('button', { name: /^helper\.ts/ })
    expect(secondToggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(secondToggle)
    expect(secondToggle).toHaveAttribute('aria-expanded', 'true')
    const writePreview = screen.getByRole('region', { name: 'File preview for src/helper.ts' })
    expect(writePreview).toHaveTextContent('export function greet(): string {')
    expect(writePreview.querySelector('[data-line-number="1"]')).toHaveTextContent('1')
    expect(writePreview.querySelector('[data-line-number="3"]')).toHaveTextContent('3')

    // Open in Files passes normalized relative path.
    await user.click(screen.getByRole('button', { name: 'Open in Files: src/app.ts' }))
    expect(onSelectFile).toHaveBeenCalledWith('src/app.ts')
  })

  it('user switches to git changes when files are dirty, then branch glyphs and stripped unified diff render with notices', async () => {
    const user = userEvent.setup()
    const onSelectFile = vi.fn<(relativePath: string) => void>()
    const gitChanges = vi
      .fn<(projectId: string) => Promise<WorkspaceGitChanges>>()
      .mockResolvedValue({
        projectId: 'proj-1',
        isGitRepo: true,
        branch: 'feat/workspace-dock',
        truncated: true,
        files: [
          { path: 'src/index.ts', status: 'modified', staged: true, unstaged: true },
          {
            path: 'src/renamed.ts',
            status: 'renamed',
            staged: true,
            unstaged: false,
            originalPath: 'src/legacy.ts'
          },
          { path: 'src/removed.ts', status: 'deleted', staged: false, unstaged: true }
        ]
      })
    const gitFileDiff = vi
      .fn<(request: WorkspaceGitFileDiffRequest) => Promise<WorkspaceGitFileDiff>>()
      .mockResolvedValue({
        path: 'src/index.ts',
        diff: [
          'diff --git a/src/index.ts b/src/index.ts',
          'index 1111111..2222222 100644',
          '--- a/src/index.ts',
          '+++ b/src/index.ts',
          '@@ -1,3 +1,4 @@',
          ' const keep = true',
          '---- old markdown separator',
          '-const oldVal = 1',
          '+const newVal = 2',
          '+const extra = 3'
        ].join('\n'),
        truncated: true,
        isBinary: false,
        redactedSecretsCount: 2
      })

    installWorkspacesApi({ gitChanges, gitFileDiff })

    const { container } = render(
      <ChangesTab messages={[]} onSelectFile={onSelectFile} projectId="proj-1" />
    )

    await user.click(screen.getByRole('tab', { name: /^Git/ }))

    expect(await screen.findByText('feat/workspace-dock')).toBeVisible()
    expect(screen.getByLabelText('Modified')).toHaveTextContent('M')
    expect(screen.getByLabelText('Renamed')).toHaveTextContent('R')
    expect(screen.getByLabelText('Deleted')).toHaveTextContent('D')
    expect(screen.getAllByLabelText('Staged')).toHaveLength(2)
    expect(screen.getByText('from src/legacy.ts')).toBeVisible()
    expect(screen.getByText(/additional working tree entries were omitted/i)).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Open in Files: src/removed.ts' })
    ).not.toBeInTheDocument()
    expect(container.textContent).not.toContain('·')

    // Diff is fetched lazily only when expanding the file row.
    expect(gitFileDiff).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: /^index\.ts/ }))

    const diffRegion = await screen.findByRole('region', { name: 'Git diff for src/index.ts' })
    expect(diffRegion).toHaveAttribute('tabindex', '0')
    expect(within(diffRegion).getByText('@@ -1,3 +1,4 @@')).toBeVisible()
    expect(diffRegion).toHaveTextContent('const newVal = 2')
    expect(diffRegion.querySelector('[data-old-line="1"]')).toHaveTextContent('1')
    expect(diffRegion.querySelector('[data-new-line="3"]')).toHaveTextContent('3')
    expect(diffRegion).toHaveAttribute('data-diff-added', '2')
    expect(diffRegion).toHaveAttribute('data-diff-removed', '2')
    // Per-file and toolbar aggregate +N -M stats reflect loaded git diff counts.
    expect(screen.getByLabelText('2 additions, 2 deletions')).toHaveTextContent('+2-2')
    expect(screen.getByLabelText('Loaded git diffs: 2 additions, 2 deletions')).toHaveTextContent(
      '+2-2'
    )
    // Hover actions render in an overlay so filenames keep full resting width.
    expect(container.querySelectorAll('[data-row-actions="overlay"]').length).toBeGreaterThan(0)
    // Raw git plumbing headers are stripped while removed content inside hunks stays intact.
    expect(diffRegion.textContent).not.toContain('diff --git')
    expect(diffRegion.textContent).not.toContain('index 1111111..2222222')
    expect(diffRegion.textContent).not.toContain('--- a/src/index.ts')
    expect(diffRegion.textContent).not.toContain('+++ b/src/index.ts')
    expect(diffRegion.textContent).toContain('--- old markdown separator')
    expect(screen.getByText('Redacted 2 potential secrets.')).toBeVisible()
    expect(screen.getByText('Diff truncated to 128 KiB.')).toBeVisible()
    expect(gitFileDiff).toHaveBeenCalledTimes(1)

    // Wrap lines and Expand/Collapse all controls work on git diffs.
    await user.click(screen.getByRole('button', { name: 'Toggle word wrap' }))
    expect(diffRegion).toHaveAttribute('data-wrap', 'true')

    // Collapsing and re-expanding reuses cache until Refresh.
    await user.click(screen.getByRole('button', { name: /^index\.ts/ }))
    await user.click(screen.getByRole('button', { name: /^index\.ts/ }))
    expect(gitFileDiff).toHaveBeenCalledTimes(1)

    // Clicking Refresh invalidates cache and re-fetches both gitChanges and expanded diff.
    await user.click(screen.getByRole('button', { name: 'Refresh git changes' }))
    await waitFor(() => {
      expect(gitChanges).toHaveBeenCalledTimes(2)
      expect(gitFileDiff).toHaveBeenCalledTimes(2)
    })
  })

  it('user toggles expand all and wrap lines in chat changes when multiple files are edited, then all rows expand and collapse', async () => {
    const user = userEvent.setup()
    const messages: MicoUIMessage[] = [
      createAssistantToolMessage('msg-bulk', [
        {
          type: 'dynamic-tool',
          toolCallId: 'call-a',
          toolName: 'Edit',
          state: 'output-available',
          input: { file_path: 'src/a.ts', old_string: 'const a = 1', new_string: 'const a = 2' },
          output: 'Updated'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-b',
          toolName: 'Edit',
          state: 'output-available',
          input: { file_path: 'src/b.ts', old_string: 'const b = 1', new_string: 'const b = 2' },
          output: 'Updated'
        }
      ])
    ]

    render(<ChangesTab messages={messages} projectId="proj-1" />)

    const firstToggle = screen.getByRole('button', { name: /^a\.ts/ })
    const secondToggle = screen.getByRole('button', { name: /^b\.ts/ })
    expect(firstToggle).toHaveAttribute('aria-expanded', 'true')
    expect(secondToggle).toHaveAttribute('aria-expanded', 'false')

    await user.click(screen.getByRole('button', { name: 'Expand all diffs' }))
    expect(firstToggle).toHaveAttribute('aria-expanded', 'true')
    expect(secondToggle).toHaveAttribute('aria-expanded', 'true')

    await user.click(screen.getByRole('button', { name: 'Toggle word wrap' }))
    expect(screen.getByRole('region', { name: 'File diff for src/a.ts' })).toHaveAttribute(
      'data-wrap',
      'true'
    )

    await user.click(screen.getByRole('button', { name: 'Collapse all diffs' }))
    expect(firstToggle).toHaveAttribute('aria-expanded', 'false')
    expect(secondToggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('user expands all Git diffs when many files changed, then work is bounded and a refresh drops stale requests', async () => {
    const user = userEvent.setup()
    const files: WorkspaceGitChanges['files'] = Array.from({ length: 12 }, (_, index) => ({
      path: 'file' + index + '.ts',
      status: 'modified',
      staged: false,
      unstaged: true
    }))
    const result = { projectId: 'proj-1', isGitRepo: true, branch: 'main', files, truncated: false }
    const gitChanges = vi
      .fn<NonNullable<WorkspacesApiStub['gitChanges']>>()
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce({ ...result, files: [files[11]] })
    const requests: DeferredPromise<WorkspaceGitFileDiff>[] = []
    const gitFileDiff = vi.fn<NonNullable<WorkspacesApiStub['gitFileDiff']>>(() => {
      const request = createDeferred<WorkspaceGitFileDiff>()
      requests.push(request)
      return request.promise
    })
    const complete = async (index: number) => {
      await act(async () => {
        requests[index].resolve({
          path: gitFileDiff.mock.calls[index][0].relativePath,
          diff: '',
          truncated: false,
          isBinary: false,
          redactedSecretsCount: 0
        })
      })
    }
    installWorkspacesApi({ gitChanges, gitFileDiff })
    render(<ChangesTab messages={[]} projectId="proj-1" />)
    await user.click(screen.getByRole('tab', { name: /^Git/ }))
    await user.click(await screen.findByRole('button', { name: 'Expand all diffs' }))
    expect(requests).toHaveLength(4)
    await complete(0)
    expect(requests).toHaveLength(5)
    await user.click(screen.getByRole('button', { name: 'Refresh git changes' }))
    await waitFor(() => expect(screen.queryByText('file0.ts')).not.toBeInTheDocument())
    expect(requests).toHaveLength(5)
    await complete(1)
    expect(gitFileDiff).toHaveBeenLastCalledWith({ projectId: 'proj-1', relativePath: 'file11.ts' })
    for (let index = 2; index < 6; index++) await complete(index)
    expect(requests).toHaveLength(6)
  })

  it('user opens git tab when workspace is unbound non-git or fails, then empty states and retry work', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ChangesTab messages={[]} projectId={null} />)

    await user.click(screen.getByRole('tab', { name: /^Git/ }))
    expect(screen.getByText('Bind a workspace to inspect Git working tree changes.')).toBeVisible()

    const gitChanges = vi
      .fn<(projectId: string) => Promise<WorkspaceGitChanges>>()
      .mockRejectedValueOnce(new Error('git status failed'))
      .mockResolvedValueOnce({
        projectId: 'proj-non-git',
        isGitRepo: false,
        branch: null,
        files: [],
        truncated: false
      })
      .mockResolvedValueOnce({
        projectId: 'proj-clean',
        isGitRepo: true,
        branch: null,
        files: [],
        truncated: false
      })
    installWorkspacesApi({ gitChanges })

    rerender(<ChangesTab messages={[]} projectId="proj-non-git" />)
    expect(await screen.findByText('git status failed')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('This workspace is not a Git repository.')).toBeVisible()

    rerender(<ChangesTab messages={[]} projectId="proj-clean" />)
    expect(await screen.findByText('Detached HEAD')).toBeVisible()
    expect(screen.getByText('Working tree clean.')).toBeVisible()
  })

  it('user finishes a chat response when git changes load or workspace switches, then quiet refresh runs and stale responses drop', async () => {
    const user = userEvent.setup()
    const firstDeferred = createDeferred<WorkspaceGitChanges>()
    const secondDeferred = createDeferred<WorkspaceGitChanges>()
    const thirdResult: WorkspaceGitChanges = {
      projectId: 'proj-2',
      isGitRepo: true,
      branch: 'main',
      files: [{ path: 'src/updated.ts', status: 'modified', staged: false, unstaged: true }],
      truncated: false
    }

    const gitChanges = vi
      .fn<(projectId: string) => Promise<WorkspaceGitChanges>>()
      .mockReturnValueOnce(firstDeferred.promise)
      .mockReturnValueOnce(secondDeferred.promise)
      .mockResolvedValueOnce(thirdResult)
    installWorkspacesApi({ gitChanges })

    const { rerender } = render(<ChangesTab isResponding={true} messages={[]} projectId="proj-1" />)
    await user.click(screen.getByRole('tab', { name: /^Git/ }))
    await waitFor(() => {
      expect(gitChanges).toHaveBeenCalledWith('proj-1')
    })

    // Switch project before proj-1 resolves.
    rerender(<ChangesTab isResponding={true} messages={[]} projectId="proj-2" />)
    await waitFor(() => {
      expect(gitChanges).toHaveBeenCalledWith('proj-2')
    })

    await act(async () => {
      secondDeferred.resolve({
        projectId: 'proj-2',
        isGitRepo: true,
        branch: 'main',
        files: [],
        truncated: false
      })
      await Promise.resolve()
    })
    expect(await screen.findByText('Working tree clean.')).toBeVisible()

    // Late response from proj-1 must not overwrite proj-2.
    await act(async () => {
      firstDeferred.resolve({
        projectId: 'proj-1',
        isGitRepo: true,
        branch: 'stale-branch',
        files: [{ path: 'stale.ts', status: 'added', staged: true, unstaged: false }],
        truncated: false
      })
      await Promise.resolve()
    })
    expect(screen.queryByText('stale-branch')).not.toBeInTheDocument()
    expect(screen.getByText('Working tree clean.')).toBeVisible()

    // Transitioning isResponding true -> false triggers quiet refresh.
    rerender(<ChangesTab isResponding={false} messages={[]} projectId="proj-2" />)
    expect(await screen.findByText('updated.ts')).toBeVisible()
    expect(gitChanges).toHaveBeenCalledTimes(3)
  })
})

describe('FilesTab', () => {
  const sampleTree: WorkspaceFileTree = {
    projectId: 'proj-1',
    truncated: false,
    entries: [
      { path: 'src', name: 'src', kind: 'directory', depth: 0 },
      { path: 'src/components', name: 'components', kind: 'directory', depth: 1 },
      { path: 'src/components/App.tsx', name: 'App.tsx', kind: 'file', depth: 2, size: 120 },
      { path: 'src/index.ts', name: 'index.ts', kind: 'file', depth: 1, size: 64 },
      { path: 'README.md', name: 'README.md', kind: 'file', depth: 0, size: 32 }
    ]
  }

  it('user searches when text streams, then the in-flight search still returns', async () => {
    const user = userEvent.setup()
    const results = createDeferred<WorkspaceFileTree>()
    const listFiles = vi
      .fn<typeof window.api.workspaces.listFiles>()
      .mockResolvedValueOnce({ ...sampleTree, truncated: true })
      .mockReturnValue(results.promise)
    installWorkspacesApi({ listFiles })
    const files = () => (
      <FilesTab
        projectId="proj-1"
        selectedFilePath={null}
        touchedPaths={new Map([['README.md', 'read']])}
        isResponding
        onSelectFilePath={() => undefined}
      />
    )
    const { rerender } = render(files())
    expect(await screen.findByText(/Partial tree/)).toBeVisible()
    await user.type(screen.getByLabelText('Search workspace files'), 'target')
    await waitFor(() =>
      expect(listFiles).toHaveBeenCalledWith(expect.objectContaining({ query: 'target' }))
    )
    rerender(files())
    await act(async () => {
      results.resolve({
        projectId: 'proj-1',
        truncated: false,
        entries: [{ kind: 'file', name: 'target.ts', path: 'deep/target.ts', depth: 1 }]
      })
    })
    expect(screen.getByRole('button', { name: /target\.ts/ })).toBeVisible()
    expect(listFiles).toHaveBeenCalledTimes(2)
  })

  it('user searches when the initial tree is truncated, then deep files appear in search and Touched', async () => {
    const user = userEvent.setup()
    const deepFile = 'src/deeper/target.ts'
    const listFiles = vi
      .fn<typeof window.api.workspaces.listFiles>()
      .mockResolvedValueOnce({ ...sampleTree, truncated: true })
      .mockResolvedValue({
        projectId: 'proj-1',
        truncated: false,
        entries: [{ kind: 'file', name: 'target.ts', path: deepFile, depth: 2 }]
      })
    installWorkspacesApi({ listFiles })
    render(
      <FilesTab
        projectId="proj-1"
        selectedFilePath={null}
        touchedPaths={new Map([[deepFile, 'edited']])}
        onSelectFilePath={() => undefined}
      />
    )
    expect(await screen.findByText(/Partial tree/)).toBeVisible()
    await user.type(screen.getByLabelText('Search workspace files'), 'target')
    expect(await screen.findByRole('button', { name: /target\.ts/ })).toBeVisible()
    expect(listFiles).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-1', query: 'target' })
    )
    await user.click(screen.getByRole('button', { name: 'Clear file search' }))
    await user.click(screen.getByRole('button', { name: /^Touched/ }))
    expect(await screen.findByLabelText('Edited in chat')).toBeVisible()
    expect(listFiles).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-1', paths: [deepFile] })
    )
  })

  it('user browses workspace files when tree loads, then folders expand and search or touched toggle narrows results', async () => {
    const user = userEvent.setup()
    const listFiles = vi.fn<typeof window.api.workspaces.listFiles>().mockResolvedValue(sampleTree)
    const onSelectFilePath = vi.fn<(path: string | null) => void>()
    installWorkspacesApi({ listFiles })

    const touchedPaths = new Map<string, 'created' | 'edited' | 'read'>([
      ['/Users/dev/repo/src/components/App.tsx', 'edited'],
      ['README.md', 'read'],
      ['outside/not-in-tree.ts', 'created']
    ])

    const { container } = render(
      <FilesTab
        onSelectFilePath={onSelectFilePath}
        projectId="proj-1"
        projectRootPath="/Users/dev/repo"
        selectedFilePath={null}
        touchedPaths={touchedPaths}
      />
    )

    // Root dir `src` starts expanded -> `index.ts` and `components` are visible; nested `App.tsx` is hidden.
    expect(await screen.findByRole('button', { name: /index\.ts/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /components/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /App\.tsx/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reveal workspace' })).not.toBeInTheDocument()
    expect(container.textContent).not.toContain('·')

    // Expanding nested directory reveals its child.
    await user.click(screen.getByRole('button', { name: /components/ }))
    expect(screen.getByRole('button', { name: /App\.tsx/ })).toBeVisible()

    // Collapsing root directory hides descendants.
    await user.click(screen.getByRole('button', { name: 'src' }))
    expect(screen.queryByRole('button', { name: /index\.ts/ })).not.toBeInTheDocument()

    // Touched toggle shows workspace match count (2) and flat list with single-letter status glyphs.
    const touchedButton = screen.getByRole('button', { name: /^Touched/ })
    expect(touchedButton).toHaveAttribute('aria-pressed', 'false')
    expect(touchedButton).toHaveTextContent('2')
    await user.click(touchedButton)
    expect(touchedButton).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Edited in chat')).toHaveTextContent('M')
    expect(screen.getByLabelText('Read in chat')).toHaveTextContent('R')
    expect(screen.queryByRole('button', { name: /index\.ts/ })).not.toBeInTheDocument()

    // Searching filters directly and clear button resets search.
    const searchInput = screen.getByLabelText('Search workspace files')
    await user.type(searchInput, 'App')
    expect(screen.getByRole('button', { name: /App\.tsx/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /README\.md/ })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Clear file search' }))
    expect(searchInput).toHaveValue('')
    expect(screen.getByRole('button', { name: /README\.md/ })).toBeVisible()
  })

  it('user previews a selected file when opening from changes or tree, then master-detail reader supports wrap copy editor and back', async () => {
    const user = userEvent.setup()
    // Browser seam stub: jsdom does not provide a real clipboard implementation.
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })

    const listFiles = vi.fn<typeof window.api.workspaces.listFiles>().mockResolvedValue(sampleTree)
    const readFilePreview = vi
      .fn<(request: WorkspaceFilePreviewRequest) => Promise<WorkspaceFilePreview>>()
      .mockResolvedValueOnce({
        path: 'src/index.ts',
        text: 'export const answer = 42\nexport const ready = true',
        rawBytes: 2_048,
        truncated: true,
        isBinary: false,
        redactedSecretsCount: 1,
        language: 'ts'
      })
      .mockResolvedValueOnce({
        path: 'assets/logo.png',
        text: '',
        rawBytes: 4_096,
        truncated: false,
        isBinary: true,
        redactedSecretsCount: 0
      })
    const onSelectFilePath = vi.fn<(path: string | null) => void>()
    const onOpenExternalFile = vi.fn<(relativePath: string) => void>()
    installWorkspacesApi({ listFiles, readFilePreview })

    const { container, rerender } = render(
      <FilesTab
        externalEditorLabel="Cursor"
        onOpenExternalFile={onOpenExternalFile}
        onSelectFilePath={onSelectFilePath}
        projectId="proj-1"
        projectRootPath="/Users/dev/repo"
        selectedFilePath="/Users/dev/repo/src/index.ts"
        touchedPaths={new Map()}
      />
    )

    await waitFor(() => {
      expect(readFilePreview).toHaveBeenCalledWith({
        projectId: 'proj-1',
        relativePath: 'src/index.ts'
      })
    })

    // Master-Detail Read Mode hides the file tree and search bar so the code canvas fills full height.
    expect(screen.queryByRole('region', { name: 'Workspace file tree' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Search workspace files')).not.toBeInTheDocument()
    expect(container.textContent).not.toContain('·')

    const previewRegion = await screen.findByRole('region', {
      name: 'File preview for src/index.ts'
    })
    expect(previewRegion).toHaveTextContent('export const answer = 42')
    expect(previewRegion).toHaveAttribute('data-wrap', 'false')
    const line1Number = previewRegion.querySelector('[data-line-number="1"]')
    expect(line1Number).toHaveTextContent('1')
    expect(line1Number).toHaveClass('leading-[19px]')
    expect(previewRegion.querySelector('[data-line-number="2"]')).toHaveTextContent('2')
    expect(within(previewRegion).getByText('2 lines')).toBeVisible()
    expect(screen.getByText('index.ts')).toBeVisible()
    expect(screen.getByText('2.0 KiB')).toBeVisible()
    expect(screen.getByText('Preview truncated to 64 KiB.')).toBeVisible()
    expect(screen.getByText('Redacted 1 potential secret.')).toBeVisible()
    // No duplicate Close preview button beside Back to files.
    expect(screen.queryByRole('button', { name: 'Close preview' })).not.toBeInTheDocument()

    // In-viewer Quick Find highlights matches and closes on Escape.
    await user.click(screen.getByRole('button', { name: 'Find in file' }))
    const findInput = screen.getByLabelText('Find in file')
    await user.type(findInput, 'export')
    expect(within(previewRegion).getByRole('status')).toHaveTextContent('1 / 2')
    expect(previewRegion.querySelectorAll('mark[data-find-match="true"]')).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: 'Next match' }))
    expect(within(previewRegion).getByRole('status')).toHaveTextContent('2 / 2')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'Find in file' })).not.toBeInTheDocument()

    // Word wrap toggles cleanly on WorkspaceCodeViewer.
    const wrapButton = screen.getByRole('button', { name: 'Toggle word wrap' })
    expect(wrapButton).toHaveAttribute('aria-pressed', 'false')
    await user.click(wrapButton)
    expect(screen.getByRole('button', { name: 'Disable word wrap' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(previewRegion).toHaveAttribute('data-wrap', 'true')

    // Copy file content writes code text to clipboard; Open in Cursor delegates relative path.
    await user.click(screen.getByRole('button', { name: 'Copy file content' }))
    expect(writeText).toHaveBeenCalledWith('export const answer = 42\nexport const ready = true')

    await user.click(screen.getByRole('button', { name: 'Open in Cursor' }))
    expect(onOpenExternalFile).toHaveBeenCalledWith('src/index.ts')

    // Back to files returns to browse mode by clearing selection.
    await user.click(screen.getByRole('button', { name: 'Back to files' }))
    expect(onSelectFilePath).toHaveBeenCalledWith(null)

    // Binary preview shows calm borderless notice and byte size instead of code canvas.
    rerender(
      <FilesTab
        onSelectFilePath={onSelectFilePath}
        projectId="proj-1"
        projectRootPath="/Users/dev/repo"
        selectedFilePath="assets/logo.png"
        touchedPaths={new Map()}
      />
    )
    expect(await screen.findByText('Binary file preview is not available.')).toBeVisible()
    expect(screen.getAllByText('4.0 KiB').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Close preview' })).not.toBeInTheDocument()
  })

  it('user switches files when preview is loading or unbinds workspace, then stale previews drop and empty state shows', async () => {
    const firstDeferred = createDeferred<WorkspaceFilePreview>()
    const secondDeferred = createDeferred<WorkspaceFilePreview>()
    const listFiles = vi.fn<typeof window.api.workspaces.listFiles>().mockResolvedValue(sampleTree)
    const readFilePreview = vi
      .fn<(request: WorkspaceFilePreviewRequest) => Promise<WorkspaceFilePreview>>()
      .mockReturnValueOnce(firstDeferred.promise)
      .mockReturnValueOnce(secondDeferred.promise)
    installWorkspacesApi({ listFiles, readFilePreview })

    const { rerender } = render(
      <FilesTab
        onSelectFilePath={vi.fn<(path: string | null) => void>()}
        projectId="proj-1"
        selectedFilePath="src/index.ts"
        touchedPaths={new Map()}
      />
    )

    await waitFor(() => {
      expect(readFilePreview).toHaveBeenCalledWith({
        projectId: 'proj-1',
        relativePath: 'src/index.ts'
      })
    })

    // Switch to another file before the first preview resolves.
    rerender(
      <FilesTab
        onSelectFilePath={vi.fn<(path: string | null) => void>()}
        projectId="proj-1"
        selectedFilePath="README.md"
        touchedPaths={new Map()}
      />
    )

    await act(async () => {
      secondDeferred.resolve({
        path: 'README.md',
        text: '# Latest Preview',
        rawBytes: 16,
        truncated: false,
        isBinary: false,
        redactedSecretsCount: 0,
        language: 'md'
      })
      await Promise.resolve()
    })
    const latestRegion = await screen.findByRole('region', {
      name: 'File preview for README.md'
    })
    expect(latestRegion).toHaveTextContent('# Latest Preview')

    // Late resolution of the older preview must be ignored.
    await act(async () => {
      firstDeferred.resolve({
        path: 'src/index.ts',
        text: 'STALE CONTENT',
        rawBytes: 13,
        truncated: false,
        isBinary: false,
        redactedSecretsCount: 0,
        language: 'ts'
      })
      await Promise.resolve()
    })
    expect(latestRegion).not.toHaveTextContent('STALE CONTENT')
    expect(latestRegion).toHaveTextContent('# Latest Preview')

    // Unbound workspace shows clean empty state.
    rerender(
      <FilesTab
        onSelectFilePath={vi.fn<(path: string | null) => void>()}
        projectId={null}
        selectedFilePath={null}
        touchedPaths={new Map()}
      />
    )
    expect(screen.getByText('Bind a workspace to browse project files.')).toBeVisible()
  })

  it('user retries workspace files when listing fails or finishes a turn, then retry refresh and quiet turn reload work', async () => {
    const user = userEvent.setup()
    const listFiles = vi
      .fn<typeof window.api.workspaces.listFiles>()
      .mockRejectedValueOnce(new Error('disk offline'))
      .mockResolvedValueOnce(sampleTree)
      .mockResolvedValueOnce({
        projectId: 'proj-1',
        truncated: false,
        entries: [{ path: 'manual.ts', name: 'manual.ts', kind: 'file', depth: 0, size: 10 }]
      })
      .mockResolvedValueOnce({
        projectId: 'proj-1',
        truncated: false,
        entries: [{ path: 'fresh.ts', name: 'fresh.ts', kind: 'file', depth: 0, size: 12 }]
      })
    installWorkspacesApi({ listFiles })

    const { rerender } = render(
      <FilesTab
        isResponding={true}
        onSelectFilePath={vi.fn<(path: string | null) => void>()}
        projectId="proj-1"
        selectedFilePath={null}
        touchedPaths={new Map()}
      />
    )

    expect(await screen.findByText('disk offline')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: /index\.ts/ })).toBeVisible()

    // Manual Refresh button reloads workspace file tree.
    await user.click(screen.getByRole('button', { name: 'Refresh files' }))
    expect(await screen.findByRole('button', { name: /manual\.ts/ })).toBeVisible()

    // Transitioning isResponding true -> false refreshes workspace files quietly.
    rerender(
      <FilesTab
        isResponding={false}
        onSelectFilePath={vi.fn<(path: string | null) => void>()}
        projectId="proj-1"
        selectedFilePath={null}
        touchedPaths={new Map()}
      />
    )
    expect(await screen.findByRole('button', { name: /fresh\.ts/ })).toBeVisible()
    expect(listFiles).toHaveBeenCalledTimes(4)
  })

  it('user navigates the file tree with arrow keys and Enter when browsing, then directories expand collapse and files open', async () => {
    const user = userEvent.setup()
    const listFiles = vi.fn<typeof window.api.workspaces.listFiles>().mockResolvedValue(sampleTree)
    const onSelectFilePath = vi.fn<(path: string | null) => void>()
    installWorkspacesApi({ listFiles })

    render(
      <FilesTab
        onSelectFilePath={onSelectFilePath}
        projectId="proj-1"
        selectedFilePath={null}
        touchedPaths={new Map()}
      />
    )

    const tree = await screen.findByRole('tree', { name: 'Workspace files' })
    const srcButton = within(tree).getByRole('button', { name: 'src' })
    srcButton.focus()

    // ArrowRight on expanded directory moves to its first child (`components`).
    await user.keyboard('{ArrowRight}')
    const componentsButton = within(tree).getByRole('button', { name: /components/ })
    expect(componentsButton).toHaveFocus()

    // ArrowRight on collapsed `components` expands it; ArrowDown focuses `App.tsx`.
    await user.keyboard('{ArrowRight}')
    expect(componentsButton).toHaveAttribute('aria-expanded', 'true')
    await user.keyboard('{ArrowDown}')
    const appButton = within(tree).getByRole('button', { name: /App\.tsx/ })
    expect(appButton).toHaveFocus()

    // ArrowLeft on a file jumps focus up to its parent directory.
    await user.keyboard('{ArrowLeft}')
    expect(componentsButton).toHaveFocus()

    // ArrowDown back to App.tsx and Enter opens the file.
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onSelectFilePath).toHaveBeenCalledWith('src/components/App.tsx')
  })

  it('user inspects files when dock width reaches 600px, then adaptive split view renders tree and code viewer side by side', async () => {
    const listFiles = vi.fn<typeof window.api.workspaces.listFiles>().mockResolvedValue(sampleTree)
    const readFilePreview = vi
      .fn<(request: WorkspaceFilePreviewRequest) => Promise<WorkspaceFilePreview>>()
      .mockResolvedValue({
        path: 'src/index.ts',
        text: 'export const split = true',
        rawBytes: 25,
        truncated: false,
        isBinary: false,
        redactedSecretsCount: 0,
        language: 'ts'
      })
    installWorkspacesApi({ listFiles, readFilePreview })

    const { container } = render(
      <FilesTab
        dockWidth={640}
        onSelectFilePath={vi.fn<(path: string | null) => void>()}
        projectId="proj-1"
        selectedFilePath="src/index.ts"
        touchedPaths={new Map()}
      />
    )

    expect(container.querySelector('[data-layout="split"]')).not.toBeNull()
    expect(await screen.findByRole('region', { name: 'Workspace file tree' })).toBeVisible()
    expect(
      await screen.findByRole('region', { name: 'File preview for src/index.ts' })
    ).toHaveTextContent('export const split = true')
    expect(screen.queryByRole('button', { name: 'Back to files' })).not.toBeInTheDocument()
  })
})
