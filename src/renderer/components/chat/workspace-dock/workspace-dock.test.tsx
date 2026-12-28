import type { ContextMeasurement } from '@mico/protocol'
import {
  applySubagentEvent,
  getSelectedSubagentId,
  resetSubagentStoreForTests,
  resetTerminalStoreForTests
} from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { AgentsAPI, TerminalAPI } from '@shared/ipc/contracts'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { SessionPlanState } from '@shared/ipc/schemas/plan-state'
import type {
  WorkspaceFilePreview,
  WorkspaceFilePreviewRequest,
  WorkspaceFileTree
} from '@shared/ipc/schemas/workspace-inspector'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { extractChatFileActivity } from './chat-file-activity'
import {
  DEFAULT_WORKSPACE_DOCK_WIDTH,
  MIN_CHAT_COLUMN_WIDTH,
  WORKSPACE_DOCK_WIDTH_STORAGE_KEY,
  WorkspaceDock,
  type WorkspaceDockProps,
  type WorkspaceDockTab
} from './workspace-dock'

const originalApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')

function createEditMessage(): MicoUIMessage {
  return {
    id: 'msg-edit',
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolCallId: 'call-edit-1',
        toolName: 'Edit',
        state: 'output-available',
        input: {
          file_path: '/workspace/repo/src/app.ts',
          old_string: 'const version = 1',
          new_string: 'const version = 2'
        },
        output: 'Updated src/app.ts'
      }
    ]
  }
}

const sampleTree: WorkspaceFileTree = {
  projectId: 'proj-1',
  truncated: false,
  entries: [
    { path: 'src', name: 'src', kind: 'directory', depth: 0 },
    { path: 'src/app.ts', name: 'app.ts', kind: 'file', depth: 1, size: 42 },
    { path: 'src/plan.ts', name: 'plan.ts', kind: 'file', depth: 1, size: 64 }
  ]
}

const samplePlanState: SessionPlanState = {
  sessionId: '00000000-0000-4000-8000-000000000001',
  taskGraph: {
    graphRevision: 2,
    nodes: [
      {
        nodeId: 'n1',
        title: 'Inspect plan module',
        status: 'in_progress',
        dependsOn: [],
        scopeFiles: ['src/plan.ts'],
        attemptCount: 1
      }
    ]
  },
  taskProgress: {
    goal: 'Unify workspace dock',
    completed: ['Shipped Wave 2 tabs'],
    next: ['Assemble dock container'],
    blockers: ['Waiting on review']
  },
  constraints: [],
  folds: [],
  taint: {
    privateDataRead: false,
    untrustedExternalIngested: false
  }
}

const emptyProjections: SessionContextProjections = {
  sessionId: '00000000-0000-4000-8000-000000000001',
  diagnostics: {
    cancelledRuns: 0,
    checkpoints: 0,
    compactionNotices: 0,
    failedRuns: 0,
    interruptedRuns: 0,
    modelSteps: 0,
    recent: [],
    runs: 0,
    sessionId: '00000000-0000-4000-8000-000000000001',
    toolCalls: 0,
    toolFailures: 0,
    toolSuccesses: 0,
    turns: 0,
    updatesApplied: 0,
    updatesReceived: 0
  },
  steps: []
}

interface ControlledDockProps {
  readonly sessionId?: string
  readonly initialTab?: WorkspaceDockTab
  readonly projectId?: string | null
  readonly projectRootPath?: string | null
  readonly messages?: readonly MicoUIMessage[]
  readonly blockerCount?: number
  readonly terminalRunningCount?: number
  readonly contextMeasurement?: ContextMeasurement
  readonly availableWidth?: number
  readonly isNarrowViewport?: boolean
  readonly open?: boolean
  readonly onClose?: () => void
  readonly onOpenExternalFile?: (relativePath: string) => void
  readonly externalEditorLabel?: string
}

function ControlledWorkspaceDock({
  sessionId = 'session-1',
  initialTab = 'changes',
  projectId = 'proj-1',
  projectRootPath = '/workspace/repo',
  messages = [createEditMessage()],
  blockerCount = 1,
  terminalRunningCount = 0,
  contextMeasurement = {
    policyId: 'unicode-heuristic-v1',
    estimatedInputTokens: 8_200,
    applicationInputBudgetTokens: 10_000
  },
  availableWidth,
  isNarrowViewport = false,
  open = true,
  onClose = vi.fn<() => void>(),
  onOpenExternalFile,
  externalEditorLabel
}: ControlledDockProps): React.JSX.Element {
  const [activeTab, setActiveTab] = React.useState<WorkspaceDockTab>(initialTab)
  const [runningCount, setRunningCount] = React.useState(terminalRunningCount)
  const fileActivity = React.useMemo(
    () => extractChatFileActivity(messages, projectRootPath),
    [messages, projectRootPath]
  )

  const dockProps: WorkspaceDockProps = {
    sessionId,
    projectId,
    projectRootPath,
    messages,
    fileActivity,
    blockerCount,
    terminalRunningCount: runningCount,
    onTerminalRunningCountChange: setRunningCount,
    activeTab,
    onTabChange: setActiveTab,
    contextMeasurement,
    availableWidth,
    isNarrowViewport,
    open,
    onClose,
    onOpenExternalFile,
    externalEditorLabel
  }

  return <WorkspaceDock {...dockProps} />
}

beforeEach(() => {
  resetTerminalStoreForTests()
  resetSubagentStoreForTests()
})

afterEach(() => {
  cleanup()
  resetTerminalStoreForTests()
  resetSubagentStoreForTests()
  window.localStorage.removeItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)
  if (originalApiDescriptor) {
    Object.defineProperty(window, 'api', originalApiDescriptor)
  } else {
    Reflect.deleteProperty(window, 'api')
  }
  vi.restoreAllMocks()
})

describe('WorkspaceDock', () => {
  it('user switches panels when Windows caption buttons leave room for one tab, then the active tab stays visible', async () => {
    const user = userEvent.setup()
    window.localStorage.setItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY, '280')
    render(
      <div data-platform="win32">
        <ControlledWorkspaceDock initialTab="changes" />
      </div>
    )
    const tabs = within(screen.getByRole('tablist', { name: 'Workspace panels' }))
    expect(tabs.getAllByRole('tab')).toHaveLength(1)
    const more = screen.getByRole('button', { name: 'More workspace panels' })
    expect(more).toHaveAccessibleDescription('Plan (1 blocker)')
    more.focus()
    await user.keyboard('{Enter}{Escape}')
    await waitFor(() => expect(more).toHaveFocus())
    await user.click(more)
    await user.click(await screen.findByRole('menuitem', { name: 'Plan (1 blocker)' }))
    const plan = tabs.getByRole('tab', { name: 'Plan (1 blocker)' })
    expect(plan).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(plan).toHaveFocus())
    fireEvent.keyDown(window, { key: '1', code: 'Digit1', ctrlKey: true, altKey: true })
    expect(tabs.getByRole('tab', { name: 'Changes (1)' })).toHaveFocus()
  })

  it('user passes Terminal when browsing tabs, then no shell starts', async () => {
    const user = userEvent.setup()
    const list = vi.fn<TerminalAPI['list']>().mockResolvedValue({ sessions: [] })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { terminal: { list }, workspaces: { listFiles: async () => sampleTree } }
    })
    render(<ControlledWorkspaceDock initialTab="files" />)
    const tabs = within(screen.getByRole('tablist', { name: 'Workspace panels' }))
    const files = tabs.getByRole('tab', { name: 'Files' })
    files.focus()
    await user.keyboard('{ArrowRight}')
    expect(tabs.getByRole('tab', { name: 'Terminal' })).toHaveFocus()
    expect(files).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{ArrowRight}')
    expect(tabs.getByRole('tab', { name: /^Agents/ })).toHaveFocus()
    await user.keyboard('{Home}{Enter}')
    expect(tabs.getByRole('tab', { name: /^Changes/ })).toHaveAttribute('aria-selected', 'true')
    expect(list).not.toHaveBeenCalled()
  })

  it('user switches panels when filtering, then Files and Changes keep their filters', async () => {
    const user = userEvent.setup()
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { workspaces: { listFiles: async () => sampleTree } }
    })
    render(<ControlledWorkspaceDock />)
    const tabs = within(screen.getByRole('tablist', { name: 'Workspace panels' }))
    await user.click(await screen.findByRole('tab', { name: 'Git' }))
    await user.click(tabs.getByRole('tab', { name: 'Files' }))
    await user.type(await screen.findByLabelText('Search workspace files'), 'app')
    await user.click(tabs.getByRole('tab', { name: /^Changes/ }))
    expect(screen.getByRole('tab', { name: 'Git' })).toHaveAttribute('aria-selected', 'true')
    await user.click(tabs.getByRole('tab', { name: 'Files' }))
    expect(screen.getByLabelText('Search workspace files')).toHaveValue('app')
  })

  it('user opens the dock when drafting a first message, then Agents and Plan appear only after session creation', () => {
    const { rerender } = render(
      <ControlledWorkspaceDock initialTab="plan" sessionId="" messages={[]} />
    )
    expect(screen.queryByRole('tab', { name: /Agents/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: /Plan/ })).not.toBeInTheDocument()
    rerender(<ControlledWorkspaceDock sessionId="created" />)
    expect(screen.getByRole('tab', { name: /^Agents/ })).toBeVisible()
    expect(screen.getByRole('tab', { name: /Plan/ })).toBeVisible()
  })

  it('user switches all six tabs and keeps Terminal alive when browsing other tabs, then panels and cross-tab jumps work', async () => {
    const user = userEvent.setup()
    const onOpenExternalFile = vi.fn<(relativePath: string) => void>()
    const listFiles = vi
      .fn<(projectId: string) => Promise<WorkspaceFileTree>>()
      .mockResolvedValue(sampleTree)
    const readFilePreview = vi.fn<
      (request: WorkspaceFilePreviewRequest) => Promise<WorkspaceFilePreview>
    >(async ({ relativePath }) => ({
      path: relativePath,
      text: `// content of ${relativePath}`,
      rawBytes: 32,
      truncated: false,
      isBinary: false,
      redactedSecretsCount: 0,
      language: 'ts'
    }))
    const planState = vi
      .fn<(sessionId: string) => Promise<SessionPlanState>>()
      .mockResolvedValue(samplePlanState)
    const contextProjections = vi
      .fn<(sessionId: string) => Promise<SessionContextProjections>>()
      .mockResolvedValue(emptyProjections)
    const listTerminals = vi.fn<TerminalAPI['list']>().mockResolvedValue({ sessions: [] })
    const createTerminal = vi.fn<TerminalAPI['create']>().mockResolvedValue({
      session: {
        id: 'term-1',
        projectId: 'proj-1',
        name: 'Terminal 1',
        status: 'connected',
        exitCode: null,
        createdAt: 1_700_000_000_000
      },
      scrollback: ''
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        workspaces: { listFiles, readFilePreview },
        sessions: { planState, contextProjections },
        terminal: {
          list: listTerminals,
          create: createTerminal,
          attach: vi.fn<TerminalAPI['attach']>(),
          write: vi.fn<TerminalAPI['write']>().mockResolvedValue(undefined),
          resize: vi.fn<TerminalAPI['resize']>().mockResolvedValue(undefined),
          kill: vi.fn<TerminalAPI['kill']>().mockResolvedValue(undefined),
          restart: vi.fn<TerminalAPI['restart']>(),
          onEvent: vi.fn<TerminalAPI['onEvent']>().mockReturnValue(() => undefined)
        }
      }
    })

    render(
      <ControlledWorkspaceDock
        externalEditorLabel="Cursor"
        initialTab="changes"
        onOpenExternalFile={onOpenExternalFile}
      />
    )

    const dock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    expect(dock).toHaveClass('workspace-dock-surface')
    expect(dock).toHaveClass('flex')
    expect(dock).not.toHaveClass('hidden')
    const tablist = within(dock).getByRole('tablist', { name: 'Workspace panels' })
    expect(tablist).toHaveAttribute('data-tab-layout', 'label')
    expect(within(tablist).getByRole('tab', { name: /Changes.*1/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(within(tablist).getByRole('tab', { name: 'Files' })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Terminal' })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Agents' })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Plan (1 blocker)' })).toBeVisible()
    const contextTab = within(tablist).getByRole('tab', { name: 'Context (82%)' })
    expect(contextTab).toBeVisible()
    expect(contextTab).toHaveTextContent('82%')
    expect(contextTab.querySelector('svg')).not.toBeNull()
    expect(tablist.querySelector('[data-slot="badge"]')).toBeNull()
    expect(dock.textContent).not.toContain('·')

    // Open Terminal tab and verify one live session starts.
    await user.click(within(tablist).getByRole('tab', { name: 'Terminal' }))
    expect(await within(dock).findByRole('button', { name: 'Terminal 1' })).toBeVisible()
    expect(createTerminal).toHaveBeenCalledTimes(1)

    // Jump from Changes -> Files via Open in Files button and launch external editor while Terminal stays mounted.
    await user.click(within(tablist).getByRole('tab', { name: /^Changes/ }))
    await user.click(within(dock).getByRole('button', { name: 'Open in Files: src/app.ts' }))
    expect(within(tablist).getByRole('tab', { name: 'Files' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    const appPreview = await within(dock).findByRole('region', {
      name: 'File preview for src/app.ts'
    })
    expect(appPreview).toHaveTextContent('// content of src/app.ts')
    await user.click(within(dock).getByRole('button', { name: 'Open in Cursor' }))
    expect(onOpenExternalFile).toHaveBeenCalledWith('src/app.ts')

    // Returning to Terminal keeps the existing session alive without recreating or re-listing.
    await user.click(within(tablist).getByRole('tab', { name: 'Terminal' }))
    expect(within(dock).getByRole('button', { name: 'Terminal 1' })).toBeVisible()
    expect(listTerminals).toHaveBeenCalledTimes(1)
    expect(createTerminal).toHaveBeenCalledTimes(1)

    // Switch to Agents tab with zero subagents and verify clean empty state.
    await user.click(within(tablist).getByRole('tab', { name: 'Agents' }))
    expect(await within(dock).findByText('No subagents in this session')).toBeVisible()

    // Switch to Plan tab and jump via scopeFiles chip to Files preview.
    await user.click(within(tablist).getByRole('tab', { name: /^Plan/ }))
    expect(await within(dock).findByText('Inspect plan module')).toBeVisible()
    await user.click(within(dock).getByRole('button', { name: 'src/plan.ts' }))
    expect(within(tablist).getByRole('tab', { name: 'Files' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    const planPreview = await within(dock).findByRole('region', {
      name: 'File preview for src/plan.ts'
    })
    expect(planPreview).toHaveTextContent('// content of src/plan.ts')

    // Switch to Context tab and verify embedded workbench renders cleanly.
    await user.click(within(tablist).getByRole('tab', { name: 'Context (82%)' }))
    expect(await within(dock).findByText('Context projection')).toBeVisible()
    expect(await within(dock).findByText('No activity yet.')).toBeVisible()
    expect(dock.textContent).not.toContain('·')
  })

  it('user docks the sidebar in a 1000px desktop window when space is tight, then width clamps safely and tabs adapt to icons', () => {
    const availableWidth = 752
    const expectedClampedWidth = availableWidth - MIN_CHAT_COLUMN_WIDTH

    render(<ControlledWorkspaceDock availableWidth={availableWidth} initialTab="changes" />)

    const dock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    const sash = within(dock).getByRole('separator', { name: 'Resize workspace panel' })
    expect(sash).toHaveAttribute('aria-valuenow', String(expectedClampedWidth))
    expect(sash).toHaveAttribute('aria-valuemax', String(expectedClampedWidth))
    expect(dock.style.getPropertyValue('--workspace-dock-width')).toBe(`${expectedClampedWidth}px`)

    const tablist = within(dock).getByRole('tablist', { name: 'Workspace panels' })
    expect(tablist).toHaveAttribute('data-tab-layout', 'icon')
    expect(within(tablist).getByRole('tab', { name: 'Changes (1)' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(within(tablist).getByRole('tab', { name: 'Files' })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Terminal' })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Agents' })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Plan (1 blocker)' })).toBeVisible()
    const compactContextTab = within(tablist).getByRole('tab', { name: 'Context (82%)' })
    expect(compactContextTab).toBeVisible()
    expect(compactContextTab).toHaveTextContent('82%')
    expect(compactContextTab.querySelector('svg')).not.toBeNull()
    expect(dock.textContent).not.toContain('·')
  })

  it('user resizes the dock with keyboard, double-click, and expand toggle when docked, then width updates and persists', async () => {
    const user = userEvent.setup()
    window.localStorage.setItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY, '500')
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        sessions: {
          contextProjections: vi
            .fn<(sessionId: string) => Promise<SessionContextProjections>>()
            .mockResolvedValue(emptyProjections)
        }
      }
    })

    render(<ControlledWorkspaceDock initialTab="changes" />)

    const dock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    const sash = within(dock).getByRole('separator', { name: 'Resize workspace panel' })
    expect(sash).toHaveAttribute('aria-valuenow', '500')
    expect(dock.style.getPropertyValue('--workspace-dock-width')).toBe('500px')

    // ArrowLeft widens by 24px and persists.
    sash.focus()
    await user.keyboard('{ArrowLeft}')
    expect(sash).toHaveAttribute('aria-valuenow', '524')
    expect(window.localStorage.getItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)).toBe('524')

    // ArrowRight narrows by 24px and persists.
    await user.keyboard('{ArrowRight}')
    expect(sash).toHaveAttribute('aria-valuenow', '500')
    expect(window.localStorage.getItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)).toBe('500')

    // Home resets to default width (496px).
    await user.keyboard('{Home}')
    expect(sash).toHaveAttribute('aria-valuenow', String(DEFAULT_WORKSPACE_DOCK_WIDTH))
    expect(window.localStorage.getItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)).toBe(
      String(DEFAULT_WORKSPACE_DOCK_WIDTH)
    )

    // Expand widens panel and toggles label to Restore; clicking Restore returns to default width.
    const expandButton = within(dock).getByRole('button', { name: 'Expand workspace panel' })
    await user.click(expandButton)
    const expandedValue = Number(sash.getAttribute('aria-valuenow'))
    expect(expandedValue).toBeGreaterThanOrEqual(620)
    const restoreButton = within(dock).getByRole('button', {
      name: 'Restore workspace panel width'
    })
    await user.click(restoreButton)
    expect(sash).toHaveAttribute('aria-valuenow', String(DEFAULT_WORKSPACE_DOCK_WIDTH))

    // Double-click sash resets custom width to default width.
    sash.focus()
    await user.keyboard('{ArrowLeft}')
    expect(sash).toHaveAttribute('aria-valuenow', String(DEFAULT_WORKSPACE_DOCK_WIDTH + 24))
    fireEvent.doubleClick(sash)
    expect(sash).toHaveAttribute('aria-valuenow', String(DEFAULT_WORKSPACE_DOCK_WIDTH))
    expect(window.localStorage.getItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)).toBe(
      String(DEFAULT_WORKSPACE_DOCK_WIDTH)
    )
  })

  it('user closes the dock with Escape or Close button when open on desktop or narrow sheet, then onClose fires cleanly', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn<() => void>()

    const { rerender } = render(<ControlledWorkspaceDock initialTab="changes" onClose={onClose} />)

    const dock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    // Pressing Escape while focus is inside the dock calls onClose.
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)

    // Clicking Close workspace panel calls onClose.
    await user.click(within(dock).getByRole('button', { name: 'Close workspace panel' }))
    expect(onClose).toHaveBeenCalledTimes(2)

    // Narrow viewport renders a right-side Sheet dialog with the same accessible name.
    rerender(
      <ControlledWorkspaceDock initialTab="changes" isNarrowViewport={true} onClose={onClose} />
    )
    const dialog = await screen.findByRole('dialog', { name: 'Workspace inspector' })
    expect(dialog).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: 'Close workspace panel' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(3))
  })

  it('user docks the panel on Windows when safe caption zone narrows the header, then tabs switch to compact icons until wide', () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        windowControls: { platform: 'win32' }
      }
    })
    window.localStorage.setItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY, '496')

    const { rerender } = render(<ControlledWorkspaceDock initialTab="changes" />)

    const dock = screen.getByRole('complementary', { name: 'Workspace inspector' })
    const tablist = within(dock).getByRole('tablist', { name: 'Workspace panels' })
    expect(tablist).toHaveAttribute('data-tab-layout', 'icon')
    expect(within(tablist).getByRole('tab', { name: 'Context (82%)' })).toHaveTextContent('82%')

    // Widening to 620px clears 486px after the 124px Win32 safe zone (496px), restoring text labels.
    fireEvent.click(within(dock).getByRole('button', { name: 'Expand workspace panel' }))
    expect(tablist).toHaveAttribute('data-tab-layout', 'label')

    // Re-checking DOM [data-platform="win32"] detection also works without windowControls API.
    Reflect.deleteProperty(window, 'api')
    window.localStorage.setItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY, '496')
    rerender(
      <div data-platform="win32">
        <ControlledWorkspaceDock initialTab="changes" />
      </div>
    )
    expect(screen.getByRole('tablist', { name: 'Workspace panels' })).toHaveAttribute(
      'data-tab-layout',
      'icon'
    )
  })

  it('user monitors context pressure when usage crosses 70%, 80%, and 95%, then ring and badge update tone in both layouts', () => {
    const { rerender } = render(
      <ControlledWorkspaceDock
        contextMeasurement={{
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 6_500,
          applicationInputBudgetTokens: 10_000
        }}
        initialTab="files"
      />
    )

    const belowThreshold = screen.getByRole('tab', { name: 'Context (65%)' })
    expect(belowThreshold.querySelector('svg')).not.toBeNull()
    expect(belowThreshold).not.toHaveTextContent('65%')

    rerender(
      <ControlledWorkspaceDock
        contextMeasurement={{
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 9_600,
          applicationInputBudgetTokens: 10_000
        }}
        initialTab="files"
      />
    )
    const criticalTab = screen.getByRole('tab', { name: 'Context (96%)' })
    expect(criticalTab).toHaveTextContent('96%')
    expect(within(criticalTab).getByText('96%')).toHaveClass('text-destructive')

    // Compact icon mode preserves the critical badge and ring too.
    rerender(
      <ControlledWorkspaceDock
        availableWidth={720}
        contextMeasurement={{
          policyId: 'unicode-heuristic-v1',
          estimatedInputTokens: 9_600,
          applicationInputBudgetTokens: 10_000
        }}
        initialTab="files"
      />
    )
    const tablist = screen.getByRole('tablist', { name: 'Workspace panels' })
    expect(tablist).toHaveAttribute('data-tab-layout', 'icon')
    const compactCritical = within(tablist).getByRole('tab', { name: 'Context (96%)' })
    expect(compactCritical).toHaveTextContent('96%')
    expect(within(compactCritical).getByText('96%')).toHaveClass('text-destructive')
  })

  it('user opens the dock without a workspace when no project is bound, then Files and Terminal hide and active tab falls back', async () => {
    const { rerender } = render(
      <ControlledWorkspaceDock initialTab="files" projectId={null} projectRootPath={null} />
    )

    const tablist = screen.getByRole('tablist', { name: 'Workspace panels' })
    expect(within(tablist).queryByRole('tab', { name: 'Files' })).not.toBeInTheDocument()
    expect(within(tablist).queryByRole('tab', { name: 'Terminal' })).not.toBeInTheDocument()
    expect(within(tablist).getByRole('tab', { name: /^Changes/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(within(tablist).getByRole('tab', { name: /^Plan/ })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Context (82%)' })).toBeVisible()

    // Rebinding a project restores Files and Terminal cleanly.
    rerender(
      <ControlledWorkspaceDock
        initialTab="changes"
        projectId="proj-1"
        projectRootPath="/workspace/repo"
      />
    )
    await waitFor(() => {
      expect(within(tablist).getByRole('tab', { name: 'Files' })).toBeVisible()
      expect(within(tablist).getByRole('tab', { name: 'Terminal' })).toBeVisible()
    })
  })

  it('user presses direct tab shortcuts when the dock is open on macOS or Linux, then visible tabs switch immediately', () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        windowControls: { platform: 'darwin' },
        sessions: {
          planState: vi
            .fn<(sessionId: string) => Promise<SessionPlanState>>()
            .mockResolvedValue(samplePlanState),
          contextProjections: vi
            .fn<(sessionId: string) => Promise<SessionContextProjections>>()
            .mockResolvedValue(emptyProjections)
        },
        workspaces: {
          listFiles: vi
            .fn<(projectId: string) => Promise<WorkspaceFileTree>>()
            .mockResolvedValue(sampleTree)
        }
      }
    })

    const { rerender } = render(<ControlledWorkspaceDock initialTab="changes" />)
    const tablist = screen.getByRole('tablist', { name: 'Workspace panels' })

    // macOS Option+digit produces non-digit event.key with DigitN event.code.
    fireEvent.keyDown(window, { key: '¢', code: 'Digit4', metaKey: true, altKey: true })
    expect(within(tablist).getByRole('tab', { name: /^Agents/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    fireEvent.keyDown(window, { key: '∞', code: 'Digit5', metaKey: true, altKey: true })
    expect(within(tablist).getByRole('tab', { name: /^Plan/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    fireEvent.keyDown(window, { key: '§', code: 'Digit6', metaKey: true, altKey: true })
    expect(within(tablist).getByRole('tab', { name: 'Context (82%)' })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    // Switch to Linux where Ctrl+Alt+2 jumps to Files.
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        windowControls: { platform: 'linux' },
        sessions: {
          planState: vi
            .fn<(sessionId: string) => Promise<SessionPlanState>>()
            .mockResolvedValue(samplePlanState),
          contextProjections: vi
            .fn<(sessionId: string) => Promise<SessionContextProjections>>()
            .mockResolvedValue(emptyProjections)
        },
        workspaces: {
          listFiles: vi
            .fn<(projectId: string) => Promise<WorkspaceFileTree>>()
            .mockResolvedValue(sampleTree)
        }
      }
    })
    rerender(<ControlledWorkspaceDock initialTab="changes" />)
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', ctrlKey: true, altKey: true })
    expect(within(tablist).getByRole('tab', { name: 'Files' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })

  it('user opens Plan directly without visiting Context when runs failed, then decoupled diagnostics render run checks', async () => {
    const diagnosticsMock = vi
      .fn<(sessionId: string) => Promise<SessionDiagnostics>>()
      .mockResolvedValue({
        ...emptyProjections.diagnostics,
        failedRuns: 1,
        toolFailures: 2,
        recent: []
      })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        sessions: {
          planState: vi
            .fn<(sessionId: string) => Promise<SessionPlanState>>()
            .mockResolvedValue(samplePlanState),
          diagnostics: diagnosticsMock
        }
      }
    })

    render(<ControlledWorkspaceDock initialTab="plan" />)

    expect(await screen.findByText('1 failed run')).toBeVisible()
    expect(screen.getByText('2 tool failures')).toBeVisible()
    expect(diagnosticsMock).toHaveBeenCalledWith('session-1')
  })

  it('user sees Agents tab badge update when subagents exist, then direct shortcut switches to the Agents panel', async () => {
    const run = {
      runId: 'run-dock-1',
      sessionId: 'session-1',
      workerId: 'worker-dock-1',
      role: 'explorer',
      title: 'Inspect IPC layer',
      task: 'Review IPC schemas',
      state: 'waiting_approval' as const,
      contextMode: 'isolated' as const,
      isolationMode: 'shared-readonly' as const,
      sandboxMode: 'read-only' as const,
      approvalMode: 'ask' as const,
      delegationDepth: 1,
      budget: {
        stepsUsed: 1,
        maxSteps: 6,
        toolCallsUsed: 2,
        maxToolCalls: 16,
        inputTokensUsed: 500,
        maxInputTokens: 48_000,
        elapsedMs: 1_000,
        timeoutMs: 120_000
      },
      usage: {
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        reasoningTokens: 0,
        totalTokens: 600,
        stepsWithUsage: 1
      },
      createdAt: 1_000,
      updatedAt: 2_000
    }
    const queued = {
      ...run,
      runId: 'run-dock-2',
      workerId: 'worker-dock-2',
      title: 'Review schemas',
      state: 'queued' as const
    }
    applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run })
    applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run: queued })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        windowControls: { platform: 'linux' },
        agents: {
          listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run, queued]),
          getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
            run,
            events: [],
            hasHistory: true
          })
        }
      }
    })

    // In a narrow panel only two tabs fit beside the overflow menu.
    window.localStorage.setItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY, '300')
    render(
      <div data-platform="win32">
        <ControlledWorkspaceDock initialTab="changes" />
      </div>
    )

    const tablist = screen.getByRole('tablist', { name: 'Workspace panels' })
    expect(within(tablist).getAllByRole('tab')).toHaveLength(2)
    expect(within(tablist).getByRole('tab', { name: 'Changes (1)' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    const agentsTab = within(tablist).getByRole('tab', {
      name: 'Agents (1 waiting approval, 1 queued)'
    })
    expect(agentsTab).toBeVisible()
    const user = userEvent.setup()
    within(tablist).getByRole('tab', { name: 'Changes (1)' }).focus()
    await user.keyboard('{ArrowRight}')
    expect(agentsTab).toHaveFocus()

    // Agents stays shortcut 4 even when it is the second visible icon.
    fireEvent.keyDown(window, { key: '4', code: 'Digit4', ctrlKey: true, altKey: true })
    expect(agentsTab).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByText('Inspect IPC layer')).toBeVisible()
  })

  it('user clicks Inspect when viewing a bound node in PlanTab, then dock switches to that agent', async () => {
    const user = userEvent.setup()
    const run = {
      runId: 'run-plan-jump',
      sessionId: 'session-1',
      workerId: 'worker-plan-jump',
      role: 'coder',
      title: 'Wire TaskGraph node',
      task: 'Wire TaskGraph node',
      taskNodeId: 'node-jump',
      state: 'running' as const,
      contextMode: 'isolated' as const,
      isolationMode: 'shared-workspace' as const,
      sandboxMode: 'workspace-write' as const,
      approvalMode: 'auto' as const,
      delegationDepth: 1,
      budget: {
        stepsUsed: 1,
        maxSteps: 10,
        toolCallsUsed: 1,
        maxToolCalls: 32,
        inputTokensUsed: 300,
        maxInputTokens: 64_000,
        elapsedMs: 500,
        timeoutMs: 120_000
      },
      usage: {
        inputTokens: 300,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 60,
        reasoningTokens: 0,
        totalTokens: 360,
        stepsWithUsage: 1
      },
      createdAt: 1_000,
      updatedAt: 1_500
    }
    applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        sessions: {
          planState: vi.fn<() => Promise<SessionPlanState>>().mockResolvedValue({
            sessionId: '00000000-0000-4000-8000-000000000001',
            taskGraph: {
              graphRevision: 1,
              nodes: [
                {
                  nodeId: 'node-jump',
                  title: 'Wire TaskGraph node',
                  status: 'in_progress',
                  dependsOn: [],
                  scopeFiles: ['src/dag.ts'],
                  role: 'coder',
                  assignedRunId: 'run-plan-jump',
                  attemptCount: 1
                }
              ]
            },
            taskProgress: null,
            constraints: [],
            folds: [],
            taint: { privateDataRead: false, untrustedExternalIngested: false }
          })
        },
        agents: {
          listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
          getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
            run,
            events: [],
            hasHistory: true
          })
        }
      }
    })

    render(<ControlledWorkspaceDock initialTab="plan" />)

    const inspectButton = await screen.findByRole('button', { name: 'Inspect agent run-plan-jump' })
    await user.click(inspectButton)

    expect(getSelectedSubagentId('session-1')).toBe('run-plan-jump')
    const tablist = screen.getByRole('tablist', { name: 'Workspace panels' })
    expect(within(tablist).getByRole('tab', { name: /^Agents/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })
})
