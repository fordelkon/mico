import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { TerminalAPI } from '@shared/ipc/contracts'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionPlanState } from '@shared/ipc/schemas/plan-state'
import type {
  WorkspaceFilePreview,
  WorkspaceFilePreviewRequest,
  WorkspaceFileTree
} from '@shared/ipc/schemas/workspace-inspector'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
  readonly initialTab?: WorkspaceDockTab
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
  initialTab = 'changes',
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
    () => extractChatFileActivity(messages, '/workspace/repo'),
    [messages]
  )

  const dockProps: WorkspaceDockProps = {
    sessionId: 'session-1',
    projectId: 'proj-1',
    projectRootPath: '/workspace/repo',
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

afterEach(() => {
  window.localStorage.removeItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)
  if (originalApiDescriptor) {
    Object.defineProperty(window, 'api', originalApiDescriptor)
  } else {
    Reflect.deleteProperty(window, 'api')
  }
  vi.restoreAllMocks()
})

describe('WorkspaceDock', () => {
  it('user switches all five tabs and keeps Terminal alive when browsing other tabs, then panels and cross-tab jumps work', async () => {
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
    expect(within(tablist).getByRole('tab', { name: 'Plan (1 blocker)' })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Context' })).toBeVisible()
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
    await user.click(within(tablist).getByRole('tab', { name: 'Context' }))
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
    expect(within(tablist).getByRole('tab', { name: 'Plan (1 blocker)' })).toBeVisible()
    expect(within(tablist).getByRole('tab', { name: 'Context' })).toBeVisible()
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

    // Home resets to default width (440px).
    await user.keyboard('{Home}')
    expect(sash).toHaveAttribute('aria-valuenow', String(DEFAULT_WORKSPACE_DOCK_WIDTH))
    expect(window.localStorage.getItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)).toBe(
      String(DEFAULT_WORKSPACE_DOCK_WIDTH)
    )

    // Expand widens panel and toggles label to Restore; clicking Restore returns to 440px.
    const expandButton = within(dock).getByRole('button', { name: 'Expand workspace panel' })
    await user.click(expandButton)
    const expandedValue = Number(sash.getAttribute('aria-valuenow'))
    expect(expandedValue).toBeGreaterThanOrEqual(560)
    const restoreButton = within(dock).getByRole('button', {
      name: 'Restore workspace panel width'
    })
    await user.click(restoreButton)
    expect(sash).toHaveAttribute('aria-valuenow', String(DEFAULT_WORKSPACE_DOCK_WIDTH))

    // Double-click sash resets custom width to 440px.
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
})
