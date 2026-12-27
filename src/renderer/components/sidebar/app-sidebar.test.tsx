import { SidebarProvider } from '@mico/ui'
import { stubWindowApi } from '@renderer/test/window-api'
import type { Conversation } from '@renderer/types/chat'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AppSidebar, type AppSidebarProps } from './app-sidebar'
import {
  DEFAULT_SIDEBAR_WIDTH,
  readPersistedSidebarWidth,
  SIDEBAR_RESIZE_BOUNDS,
  SIDEBAR_WIDTH_STORAGE_KEY
} from './sidebar-width'

const sidebarProps = {
  activeConversationId: 'conversation-1',
  conversations: [
    { id: 'conversation-1', title: 'First conversation' },
    { id: 'conversation-2', title: 'Second conversation' }
  ],
  onBackFromSettings: vi.fn<() => void>(),
  onDeleteConversation: vi.fn<AppSidebarProps['onDeleteConversation']>(async () => {}),
  onNewChat: vi.fn<() => void>(),
  onOpenSettings: vi.fn<() => void>(),
  onRenameConversation: vi.fn<AppSidebarProps['onRenameConversation']>(async () => {}),
  onSelectConversation:
    vi.fn<(conversationId: string, options?: { focusComposer?: boolean }) => void>(),
  onSelectProject: vi.fn<AppSidebarProps['onSelectProject']>(),
  respondingConversationIds: new Set<string>(),
  settingsActive: false
}

let platform: 'darwin' | 'win32' | 'linux' = 'darwin'

describe('AppSidebar', () => {
  beforeEach(() => {
    platform = 'darwin'
    stubWindowApi({
      windowControls: {
        get platform() {
          return platform
        }
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function renderSidebar(overrides: Partial<AppSidebarProps> = {}) {
    return render(
      <SidebarProvider>
        <AppSidebar {...sidebarProps} {...overrides} />
      </SidebarProvider>
    )
  }

  it.each([
    { platform: 'darwin', shortcut: '{Meta>}k{/Meta}', wrongShortcut: '{Control>}k{/Control}' },
    { platform: 'win32', shortcut: '{Control>}k{/Control}', wrongShortcut: '{Meta>}k{/Meta}' },
    { platform: 'linux', shortcut: '{Control>}k{/Control}', wrongShortcut: '{Meta>}k{/Meta}' }
  ] as const)(
    'user searches on $platform when pressing the platform shortcut, then Escape closes search',
    async ({ platform: currentPlatform, shortcut, wrongShortcut }) => {
      platform = currentPlatform
      const user = userEvent.setup()
      renderSidebar()

      await user.keyboard(wrongShortcut)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

      await user.keyboard(shortcut)
      expect(await screen.findByRole('dialog', { name: 'Search' })).toBeVisible()
      expect(screen.getByRole('combobox')).toHaveFocus()

      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    }
  )

  it.each([
    { platform: 'darwin', shortcut: '{Meta>}n{/Meta}', hint: '⌘ N' },
    { platform: 'win32', shortcut: '{Control>}n{/Control}', hint: 'Ctrl N' },
    { platform: 'linux', shortcut: '{Control>}n{/Control}', hint: 'Ctrl N' }
  ] as const)(
    'user sees the new chat shortcut on $platform when hovering, then that shortcut starts a chat',
    async ({ platform: currentPlatform, shortcut, hint }) => {
      platform = currentPlatform
      const user = userEvent.setup()
      const onNewChat = vi.fn<() => void>()
      renderSidebar({ onNewChat })

      await user.hover(screen.getByRole('button', { name: 'New chat' }))
      expect(await screen.findByRole('tooltip')).toHaveTextContent(hint)
      await user.keyboard(shortcut)
      expect(onNewChat).toHaveBeenCalledOnce()
    }
  )

  it('user collapses a project when another chat responds, then its status stays visible', async () => {
    const user = userEvent.setup()
    renderSidebar({
      projects: [
        { id: 'mico', name: 'mico', rootPath: '/projects/mico', isDefault: true, available: true }
      ],
      conversations: [{ id: 'conversation-1', title: 'First conversation', projectId: 'mico' }],
      respondingConversationIds: new Set(['conversation-1'])
    })

    await user.click(screen.getByRole('button', { name: 'Toggle mico conversations' }))

    expect(screen.queryByRole('button', { name: 'First conversation' })).not.toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Generating response in mico' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Toggle mico conversations' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('user opens a project when approval is needed, then the marker identifies the waiting chat', async () => {
    const user = userEvent.setup()
    renderSidebar({
      activeConversationId: null,
      projects: [
        { id: 'mico', name: 'mico', rootPath: '/projects/mico', isDefault: false, available: true }
      ],
      conversations: [
        { id: 'one', title: 'Testing', projectId: 'mico' },
        { id: 'two', title: 'Editing', projectId: 'mico' }
      ],
      respondingConversationIds: new Set(['one', 'two']),
      awaitingApprovalIds: new Set(['two'])
    })
    expect(screen.getByRole('status', { name: 'Approval needed in mico' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Toggle mico conversations' }))
    expect(screen.getByRole('status', { name: 'Approval needed in Editing' })).toBeVisible()
    expect(screen.getByRole('status', { name: 'Generating response' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Editing' })).toHaveAccessibleDescription(
      'Approval needed'
    )
  })

  it('user searches a collapsed project when selecting a result, then that conversation opens', async () => {
    const user = userEvent.setup()
    const onSelectConversation =
      vi.fn<(id: string, options?: { focusComposer?: boolean }) => void>()
    renderSidebar({
      activeConversationId: null,
      projects: [
        {
          id: 'university',
          name: 'University',
          rootPath: '/projects/university',
          isDefault: false,
          available: true
        }
      ],
      conversations: [{ id: 'research', title: 'Research outline', projectId: 'university' }],
      onSelectConversation
    })
    expect(screen.queryByRole('button', { name: 'Research outline' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Search chats' }))
    await user.type(screen.getByRole('combobox'), 'University')
    await user.keyboard('{Enter}')

    expect(onSelectConversation).toHaveBeenCalledWith('research')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('user selects a chat when its project is collapsed, then the active group is revealed', async () => {
    const user = userEvent.setup()
    const props: AppSidebarProps = {
      ...sidebarProps,
      projects: [
        { id: 'mico', name: 'mico', rootPath: '/projects/mico', isDefault: true, available: true }
      ],
      conversations: [
        { id: 'conversation-1', title: 'First conversation' },
        { id: 'conversation-2', title: 'Project conversation', projectId: 'mico' }
      ]
    }
    const { rerender } = renderSidebar(props)
    await user.click(screen.getByRole('button', { name: 'Toggle mico conversations' }))

    rerender(
      <SidebarProvider>
        <AppSidebar {...props} activeConversationId="conversation-2" />
      </SidebarProvider>
    )

    expect(screen.getByRole('button', { name: 'Project conversation' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Toggle mico conversations' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  it('user keeps history when a workspace is unavailable, then the chat remains accessible', async () => {
    const user = userEvent.setup()
    renderSidebar({
      activeConversationId: null,
      conversations: [
        { id: 'orphan', title: 'Saved project chat', projectId: 'deleted', cwd: '/projects/old' }
      ]
    })

    await user.click(
      screen.getByRole('button', { name: 'Toggle Unavailable workspace: old conversations' })
    )

    expect(screen.getByRole('button', { name: 'Saved project chat' })).toBeVisible()
  })

  it('user reselects the current chat when its project is collapsed, then the project reopens', async () => {
    const user = userEvent.setup()
    renderSidebar({
      projects: [
        { id: 'mico', name: 'mico', rootPath: '/projects/mico', isDefault: true, available: true }
      ],
      conversations: [{ id: 'conversation-1', title: 'First conversation', projectId: 'mico' }]
    })
    await user.click(screen.getByRole('button', { name: 'Toggle mico conversations' }))
    await user.click(screen.getByRole('button', { name: 'Search chats' }))
    await user.type(screen.getByRole('combobox'), 'First conversation')
    await user.keyboard('{Enter}')

    expect(screen.getByRole('button', { name: 'First conversation' })).toBeVisible()
  })

  it.each([
    { platform: 'darwin', shortcut: '{Meta>},{/Meta}', hint: '⌘ B' },
    { platform: 'win32', shortcut: '{Control>},{/Control}', hint: 'Ctrl B' },
    { platform: 'linux', shortcut: '{Control>},{/Control}', hint: 'Ctrl B' }
  ] as const)(
    'user toggles settings with shortcut on $platform when switching views, then sidebar toggle shows its hint',
    async ({ platform: currentPlatform, shortcut, hint }) => {
      platform = currentPlatform
      const user = userEvent.setup()
      const onOpenSettings = vi.fn<() => void>()
      const onBackFromSettings = vi.fn<() => void>()
      const { rerender } = renderSidebar({
        onBackFromSettings,
        onOpenSettings,
        settingsActive: false
      })

      await user.hover(screen.getByRole('button', { name: 'Toggle sidebar' }))
      expect(await screen.findByRole('tooltip')).toHaveTextContent(hint)

      await user.keyboard(shortcut)
      expect(onOpenSettings).toHaveBeenCalledOnce()
      expect(onBackFromSettings).not.toHaveBeenCalled()

      rerender(
        <SidebarProvider>
          <AppSidebar
            {...sidebarProps}
            onBackFromSettings={onBackFromSettings}
            onOpenSettings={onOpenSettings}
            settingsActive
          />
        </SidebarProvider>
      )

      await user.keyboard(shortcut)
      expect(onBackFromSettings).toHaveBeenCalledOnce()
    }
  )

  it('user enters settings when viewing the sidebar, then Back to chat appears while New chat stays available', async () => {
    const user = userEvent.setup()
    const onBackFromSettings = vi.fn<() => void>()
    const onNewChat = vi.fn<() => void>()
    renderSidebar({
      onBackFromSettings,
      onNewChat,
      settingsActive: true,
      settingsPage: 'appearance'
    })

    const backButton = screen.getByRole('button', { name: 'Back to chat' })
    expect(backButton).toBeVisible()
    expect(screen.getByText('Esc')).toBeVisible()

    const newChatButton = screen.getByRole('button', { name: 'New chat' })
    expect(newChatButton).toBeVisible()
    expect(screen.getByRole('button', { name: 'Appearance' })).toHaveAttribute(
      'data-active',
      'true'
    )

    await user.click(newChatButton)
    expect(onNewChat).toHaveBeenCalledOnce()

    await user.click(backButton)
    expect(onBackFromSettings).toHaveBeenCalledOnce()
  })

  it('user clicks a workspace name when browsing history, then its list toggles without starting a chat', async () => {
    const user = userEvent.setup()
    const project = {
      id: 'mico',
      name: 'mico',
      rootPath: '/projects/mico',
      isDefault: true,
      available: true
    }
    const onSelectProject = vi.fn<AppSidebarProps['onSelectProject']>()
    renderSidebar({
      activeConversationId: null,
      projects: [project],
      conversations: [{ id: 'conversation-1', title: 'First conversation', projectId: 'mico' }],
      onSelectProject
    })

    expect(screen.getByRole('button', { name: 'First conversation' })).toBeVisible()

    await user.click(screen.getByText('mico'))
    expect(onSelectProject).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'First conversation' })).not.toBeInTheDocument()

    await user.click(screen.getByText('mico'))
    expect(onSelectProject).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'First conversation' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'New chat in mico' }))
    expect(onSelectProject).toHaveBeenCalledWith(project)
    expect(screen.getByRole('button', { name: 'First conversation' })).toBeVisible()
  })

  it('user clicks an unavailable workspace when viewing history, then its conversations are revealed', async () => {
    const user = userEvent.setup()
    renderSidebar({
      activeConversationId: null,
      conversations: [
        { id: 'orphan', title: 'Saved project chat', projectId: 'deleted', cwd: '/projects/old' }
      ]
    })

    await user.click(screen.getByText('Unavailable workspace: old'))

    expect(sidebarProps.onSelectProject).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Saved project chat' })).toBeVisible()
  })

  it.each([
    { platform: 'darwin', key: 'Meta', modifier: { metaKey: true }, hint: '⌘' },
    { platform: 'win32', key: 'Alt', modifier: { altKey: true }, hint: 'Alt' },
    { platform: 'linux', key: 'Alt', modifier: { altKey: true }, hint: 'Alt' }
  ] as const)(
    'user sees shortcuts when holding $key on $platform, then they hide on release',
    ({ platform: currentPlatform, key, modifier, hint }) => {
      vi.useFakeTimers()
      platform = currentPlatform
      renderSidebar()

      fireEvent.keyDown(window, { key, ...modifier })
      expect(screen.queryByText(`${hint} 1`)).not.toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(150)
      })

      expect(screen.getByText(`${hint} 1`)).toBeVisible()
      expect(screen.getByText(`${hint} 2`)).toBeVisible()
      expect(screen.queryAllByRole('button', { name: 'More actions' })).toHaveLength(0)

      fireEvent.keyDown(window, { key: 'a', ...modifier })
      fireEvent.keyUp(window, { key: 'a', ...modifier })
      expect(screen.getByText(`${hint} 1`)).toBeVisible()

      fireEvent.keyUp(window, { key })

      expect(screen.queryByText(`${hint} 1`)).not.toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'More actions' })).toHaveLength(2)
    }
  )

  it('user presses a quick chord like Cmd+C when holding Meta briefly, then shortcut hints stay hidden', () => {
    vi.useFakeTimers()
    platform = 'darwin'
    renderSidebar()

    fireEvent.keyDown(window, { key: 'Meta', metaKey: true })
    fireEvent.keyDown(window, { key: 'c', metaKey: true })
    act(() => {
      vi.advanceTimersByTime(200)
    })

    expect(screen.queryByText('⌘ 1')).not.toBeInTheDocument()
    fireEvent.keyUp(window, { key: 'Meta' })
  })

  it('user selects a conversation when pressing its command shortcut, then it opens', () => {
    const onSelectConversation =
      vi.fn<(conversationId: string, options?: { focusComposer?: boolean }) => void>()
    renderSidebar({ onSelectConversation })

    fireEvent.keyDown(window, { key: '2', metaKey: true })

    expect(onSelectConversation).toHaveBeenCalledWith('conversation-2')
  })

  it('user leaves the window when holding Alt on Windows, then shortcut hints hide', () => {
    vi.useFakeTimers()
    platform = 'win32'
    renderSidebar()

    fireEvent.keyDown(window, { key: 'Alt', altKey: true })
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(screen.getByText('Alt 1')).toBeVisible()

    fireEvent.blur(window)

    expect(screen.queryByText('Alt 1')).not.toBeInTheDocument()
  })

  it('user selects a chat when pressing Alt+2 on Windows, then that conversation opens', () => {
    platform = 'win32'
    const onSelectConversation =
      vi.fn<(conversationId: string, options?: { focusComposer?: boolean }) => void>()
    renderSidebar({ onSelectConversation })

    fireEvent.keyDown(window, { key: '2', altKey: true })

    expect(onSelectConversation).toHaveBeenCalledWith('conversation-2')
  })

  it.each([
    { name: 'Win+2', modifiers: { metaKey: true } },
    { name: 'Ctrl+2', modifiers: { ctrlKey: true } },
    { name: 'Ctrl+Alt+2', modifiers: { altKey: true, ctrlKey: true } },
    { name: 'Shift+Alt+2', modifiers: { altKey: true, shiftKey: true } },
    { name: 'Win+Alt+2', modifiers: { altKey: true, metaKey: true } }
  ])('user presses $name when on Windows, then no conversation opens', ({ modifiers }) => {
    platform = 'win32'
    const onSelectConversation = vi.fn<AppSidebarProps['onSelectConversation']>()
    renderSidebar({ onSelectConversation })

    fireEvent.keyDown(window, { key: '2', ...modifiers })

    expect(onSelectConversation).not.toHaveBeenCalled()
  })

  it('user receives a status change for another conversation when rows are stable, then unchanged titles are not read again', () => {
    let stableTitleReads = 0
    const stableConversation = {
      id: 'conversation-1',
      get title() {
        stableTitleReads += 1
        return 'Stable conversation'
      }
    } satisfies Conversation
    const conversations = [
      stableConversation,
      { id: 'conversation-2', title: 'Streaming conversation' }
    ]
    const props = { ...sidebarProps, conversations, respondingConversationIds: new Set<string>() }
    const { rerender } = render(
      <SidebarProvider>
        <AppSidebar {...props} />
      </SidebarProvider>
    )
    const readsAfterInitialRender = stableTitleReads

    rerender(
      <SidebarProvider>
        <AppSidebar {...props} respondingConversationIds={new Set(['conversation-2'])} />
      </SidebarProvider>
    )

    // The update itself must land: only the streaming row shows a status.
    expect(screen.getByRole('status', { name: 'Generating response' })).toBeVisible()
    expect(stableTitleReads).toBe(readsAfterInitialRender)
  })

  it('user presses command shortcuts when conversations are sorted and grouped, then visible order is targeted', () => {
    const onSelectConversation = vi.fn<AppSidebarProps['onSelectConversation']>()
    renderSidebar({
      activeConversationId: null,
      projects: [
        {
          id: 'closed-project',
          name: 'Closed',
          rootPath: '/projects/closed',
          isDefault: false,
          available: true
        },
        {
          id: 'open-project',
          name: 'Open',
          rootPath: '/projects/open',
          isDefault: true,
          available: true
        }
      ],
      conversations: [
        { id: 'older-recent', title: 'Older recent', lastActivityAt: 100 },
        {
          id: 'hidden-chat',
          title: 'Hidden chat',
          projectId: 'closed-project',
          lastActivityAt: 900
        },
        { id: 'newer-recent', title: 'Newer recent', lastActivityAt: 300 },
        {
          id: 'project-chat',
          title: 'Project chat',
          projectId: 'open-project',
          lastActivityAt: 200
        }
      ],
      onSelectConversation
    })

    vi.useFakeTimers()
    fireEvent.keyDown(window, { key: 'Meta', metaKey: true })
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(screen.getByRole('button', { name: /Project chat/ })).toHaveTextContent('⌘ 1')
    expect(screen.getByRole('button', { name: /Newer recent/ })).toHaveTextContent('⌘ 2')
    expect(screen.getByRole('button', { name: /Older recent/ })).toHaveTextContent('⌘ 3')

    fireEvent.keyDown(window, { key: '1', metaKey: true })
    fireEvent.keyDown(window, { key: '2', metaKey: true })

    expect(onSelectConversation).toHaveBeenNthCalledWith(1, 'project-chat')
    expect(onSelectConversation).toHaveBeenNthCalledWith(2, 'newer-recent')
  })

  it.each([
    { platform: 'darwin', name: 'Shift+Cmd+2', modifiers: { metaKey: true, shiftKey: true } },
    { platform: 'darwin', name: 'Alt+Cmd+2', modifiers: { metaKey: true, altKey: true } },
    { platform: 'darwin', name: 'Ctrl+Cmd+2', modifiers: { metaKey: true, ctrlKey: true } },
    { platform: 'linux', name: 'Super+2', modifiers: { metaKey: true } },
    { platform: 'linux', name: 'Shift+Alt+2', modifiers: { altKey: true, shiftKey: true } }
  ] as const)(
    'user presses $name when on $platform, then no conversation opens',
    ({ platform: currentPlatform, modifiers }) => {
      platform = currentPlatform
      const onSelectConversation = vi.fn<AppSidebarProps['onSelectConversation']>()
      renderSidebar({ onSelectConversation })

      fireEvent.keyDown(window, { key: '2', ...modifiers })

      expect(onSelectConversation).not.toHaveBeenCalled()
    }
  )

  it('user collapses the sidebar when toggling it, then the off-screen container is inert', async () => {
    const user = userEvent.setup()
    renderSidebar()

    const sidebar = screen.getByLabelText('Sidebar')
    expect(sidebar).not.toHaveAttribute('inert')

    await user.click(screen.getByRole('button', { name: 'Toggle sidebar' }))

    expect(sidebar).toHaveAttribute('inert')
  })

  it('user toggles the sidebar when its toolbar portals after main content, then it collapses and expands', async () => {
    const user = userEvent.setup()

    function WorkspaceShell(): React.JSX.Element {
      const [toolbarHost, setToolbarHost] = React.useState<HTMLDivElement | null>(null)
      return (
        <SidebarProvider>
          <AppSidebar {...sidebarProps} toolbarPortalTarget={toolbarHost} />
          <main aria-label="Main content">Workspace</main>
          <div ref={setToolbarHost} className="contents" />
        </SidebarProvider>
      )
    }

    render(<WorkspaceShell />)

    const main = screen.getByRole('main', { name: 'Main content' })
    const toolbar = screen.getByRole('toolbar', { name: 'Sidebar actions' })
    const toggle = screen.getByRole('button', { name: 'Toggle sidebar' })
    const sidebar = screen.getByLabelText('Sidebar')

    expect(Boolean(main.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true
    )
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(sidebar).not.toHaveAttribute('inert')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(sidebar).toHaveAttribute('inert')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(sidebar).not.toHaveAttribute('inert')
  })

  it('user presses Cmd+B when toggling sidebar, then Ctrl+Alt+B and Cmd+Shift+B do not toggle it', () => {
    renderSidebar()

    const toggle = screen.getByRole('button', { name: 'Toggle sidebar' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    fireEvent.keyDown(window, { key: 'b', ctrlKey: true, altKey: true })
    fireEvent.keyDown(window, { key: 'b', metaKey: true, shiftKey: true })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    fireEvent.keyDown(window, { key: 'b', metaKey: true })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    fireEvent.keyDown(window, { key: 'B', ctrlKey: true })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
  })

  it('user navigates to settings and back when a project was collapsed, then disclosure persists', async () => {
    const user = userEvent.setup()
    const props: AppSidebarProps = {
      ...sidebarProps,
      projects: [
        { id: 'mico', name: 'mico', rootPath: '/projects/mico', isDefault: true, available: true }
      ],
      conversations: [{ id: 'conversation-1', title: 'First conversation', projectId: 'mico' }]
    }
    const { rerender } = renderSidebar(props)

    await user.click(screen.getByRole('button', { name: 'Toggle mico conversations' }))
    expect(screen.queryByRole('button', { name: 'First conversation' })).not.toBeInTheDocument()

    rerender(
      <SidebarProvider>
        <AppSidebar {...props} settingsActive />
      </SidebarProvider>
    )
    expect(screen.getByRole('button', { name: 'Providers' })).toBeVisible()

    rerender(
      <SidebarProvider>
        <AppSidebar {...props} settingsActive={false} />
      </SidebarProvider>
    )
    expect(screen.queryByRole('button', { name: 'First conversation' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Toggle mico conversations' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('user searches when More is collapsed, then filter stays intact until cleared', async () => {
    const user = userEvent.setup()
    const onSelectSettingsPage = vi.fn<NonNullable<AppSidebarProps['onSelectSettingsPage']>>()
    renderSidebar({ settingsActive: true, onSelectSettingsPage })

    const more = screen.getByRole('button', { name: 'More settings' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Network' })).not.toBeInTheDocument()
    const search = screen.getByRole('combobox', { name: 'Search settings' })
    await user.type(search, 'timeout{Enter}')
    expect(onSelectSettingsPage).toHaveBeenCalledWith('network')
    expect(search).toHaveValue('timeout')

    await user.click(screen.getByRole('button', { name: 'Clear settings search' }))
    expect(search).toHaveValue('')
    expect(screen.getByRole('button', { name: 'More settings' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByRole('button', { name: 'Network' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'More settings' }))
    await user.type(search, 'context window{Enter}')
    expect(onSelectSettingsPage).toHaveBeenLastCalledWith('providers')
    expect(search).toHaveValue('context window')

    await user.keyboard('{Escape}')
    expect(search).toHaveValue('')
    expect(screen.getByRole('button', { name: 'MCP servers' })).toBeVisible()
  })

  it.each([
    { label: 'Appearance settings', page: 'appearance' },
    { label: 'Providers settings', page: 'providers' },
    { label: 'Workspaces settings', page: 'workspaces' },
    { label: 'Skills settings', page: 'skills' },
    { label: 'MCP settings', page: 'mcp' }
  ] as const)(
    'user picks $label when opening command search from chat, then that settings page opens',
    async ({ label, page }) => {
      const user = userEvent.setup()
      const onOpenSettings = vi.fn<() => void>()
      const onSelectSettingsPage = vi.fn<NonNullable<AppSidebarProps['onSelectSettingsPage']>>()
      renderSidebar({ onOpenSettings, onSelectSettingsPage, settingsActive: false })

      await user.click(screen.getByRole('button', { name: 'Search chats' }))
      await user.type(screen.getByRole('combobox'), label)
      await user.click(screen.getByRole('option', { name: label }))

      expect(onSelectSettingsPage).toHaveBeenCalledWith(page)
      expect(onOpenSettings).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    }
  )

  it('user searches from chat when looking for MXC, then opens the exact sandbox control', async () => {
    const user = userEvent.setup()
    const onSelectSettingsPage = vi.fn<NonNullable<AppSidebarProps['onSelectSettingsPage']>>()
    renderSidebar({ onSelectSettingsPage })
    await user.click(screen.getByRole('button', { name: 'Search chats' }))
    const query = screen.getByRole('combobox')
    expect(screen.queryByText('OS sandbox & network allowlist')).not.toBeInTheDocument()
    await user.type(query, 'mxc')
    await user.click(screen.getByRole('option', { name: /OS sandbox & network allowlist/ }))
    expect(onSelectSettingsPage).toHaveBeenCalledWith(
      'permissions',
      expect.objectContaining({
        id: 'permissions-sandbox',
        anchor: 'settings-permissions-sandbox'
      })
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('user picks New chat when opening command search, then a new chat starts', async () => {
    const user = userEvent.setup()
    const onNewChat = vi.fn<() => void>()
    renderSidebar({ onNewChat })

    await user.click(screen.getByRole('button', { name: 'Search chats' }))
    await user.type(screen.getByRole('combobox'), 'New chat')
    await user.click(screen.getByRole('option', { name: /New chat/ }))

    expect(onNewChat).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('user uses a project quick add button when the project is empty, then a project chat starts', async () => {
    const user = userEvent.setup()
    const project = {
      id: 'mico',
      name: 'mico',
      rootPath: '/projects/mico',
      isDefault: true,
      available: true
    }
    const onSelectProject = vi.fn<AppSidebarProps['onSelectProject']>()
    renderSidebar({
      activeConversationId: null,
      conversations: [],
      onSelectProject,
      projects: [project]
    })

    expect(screen.getByText('No chats in this workspace')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'New chat in mico' }))

    expect(onSelectProject).toHaveBeenCalledWith(project)
  })

  it('user opens the sidebar when no projects or conversations exist, then an empty state appears', () => {
    renderSidebar({
      activeConversationId: null,
      conversations: [],
      projects: []
    })

    expect(screen.getByText('No chats yet')).toBeVisible()
    expect(screen.queryByRole('banner')).not.toBeInTheDocument()
    expect(screen.getByRole('toolbar', { name: 'Sidebar actions' })).toBeVisible()
  })

  it('user opens the sidebar when chats are still loading, then skeletons appear instead of an empty state', () => {
    renderSidebar({
      activeConversationId: null,
      conversations: [],
      isLoading: true,
      projects: []
    })

    expect(screen.getByRole('list', { name: 'Loading chats' })).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByText('No chats yet')).not.toBeInTheDocument()
  })

  it('user views a long chat list when more than eight chats exist, then active chat stays visible until expanded', async () => {
    const user = userEvent.setup()
    const conversations = Array.from({ length: 10 }, (_, index) => ({
      id: `chat-${index + 1}`,
      title: `Chat ${index + 1}`,
      lastActivityAt: 100 - index
    }))
    renderSidebar({
      activeConversationId: 'chat-10',
      conversations
    })

    expect(screen.getByRole('button', { name: 'Chat 1' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Chat 7' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Chat 10' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Chat 8' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Chat 9' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Show more (2)' }))
    expect(screen.getByRole('button', { name: 'Chat 8' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Chat 9' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Show less' }))
    expect(screen.queryByRole('button', { name: 'Chat 8' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Chat 10' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Show more (2)' })).toBeVisible()
  })

  it('user opens command search when many chats exist, then six show until filtering reveals older matches', async () => {
    const user = userEvent.setup()
    const conversations = Array.from({ length: 8 }, (_, index) => ({
      id: `chat-${index + 1}`,
      title: `Thread item ${index + 1}`,
      lastActivityAt: 100 - index
    }))
    renderSidebar({ conversations })

    await user.click(screen.getByRole('button', { name: 'Search chats' }))

    expect(screen.getByRole('option', { name: /Thread item 1/ })).toBeVisible()
    expect(screen.getByRole('option', { name: /Thread item 6/ })).toBeVisible()
    expect(screen.queryByRole('option', { name: /Thread item 8/ })).not.toBeInTheDocument()

    await user.type(screen.getByRole('combobox'), 'Thread item 8')
    expect(screen.getByRole('option', { name: /Thread item 8/ })).toBeVisible()
  })

  it('user resizes the sidebar when storage is available, then the clamped width persists', async () => {
    const user = userEvent.setup()
    // Node's Vitest jsdom runner lacks a backed localStorage file, so supply an in-memory seam.
    const backing = new Map<string, string>([[SIDEBAR_WIDTH_STORAGE_KEY, '240']])
    const storage = {
      getItem: (key: string): string | null => backing.get(key) ?? null,
      setItem: (key: string, value: string): void => {
        backing.set(key, value)
      }
    }
    vi.stubGlobal('localStorage', storage)

    render(
      <SidebarProvider
        resize={{ ...SIDEBAR_RESIZE_BOUNDS, defaultWidth: readPersistedSidebarWidth() }}
      >
        <AppSidebar {...sidebarProps} />
      </SidebarProvider>
    )

    const handle = screen.getByRole('separator', { name: 'Resize Sidebar' })
    handle.focus()
    await user.keyboard('{ArrowRight}')

    expect(backing.get(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('248')
    expect(readPersistedSidebarWidth()).toBe(248)

    await user.dblClick(handle)
    expect(handle).toHaveAttribute('aria-valuenow', String(DEFAULT_SIDEBAR_WIDTH))
    expect(backing.get(SIDEBAR_WIDTH_STORAGE_KEY)).toBe(String(DEFAULT_SIDEBAR_WIDTH))

    backing.set(SIDEBAR_WIDTH_STORAGE_KEY, '150')
    expect(readPersistedSidebarWidth()).toBe(SIDEBAR_RESIZE_BOUNDS.minWidth)

    backing.set(SIDEBAR_WIDTH_STORAGE_KEY, '999')
    expect(readPersistedSidebarWidth()).toBe(SIDEBAR_RESIZE_BOUNDS.maxWidth)

    backing.set(SIDEBAR_WIDTH_STORAGE_KEY, 'not-a-number')
    expect(readPersistedSidebarWidth()).toBe(SIDEBAR_RESIZE_BOUNDS.defaultWidth)

    vi.stubGlobal('localStorage', {
      getItem: (): string | null => {
        throw new Error('Storage denied')
      },
      setItem: (): void => {
        throw new Error('Storage denied')
      }
    })
    expect(readPersistedSidebarWidth()).toBe(SIDEBAR_RESIZE_BOUNDS.defaultWidth)
  })

  it('user navigates externally to a More page when More is collapsed, then More expands and marks the active page', () => {
    const { rerender } = renderSidebar({
      settingsActive: true,
      settingsPage: 'permissions'
    })

    expect(screen.getByRole('button', { name: 'More settings' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(screen.queryByRole('button', { name: 'Hooks' })).not.toBeInTheDocument()

    rerender(
      <SidebarProvider>
        <AppSidebar {...sidebarProps} settingsActive settingsPage="hooks" />
      </SidebarProvider>
    )

    expect(screen.getByRole('button', { name: 'More settings' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByRole('button', { name: 'Hooks' })).toHaveAttribute('aria-current', 'page')
  })

  it('user enters an exact setting title when a page also matches, then Enter opens that setting', async () => {
    const user = userEvent.setup()
    const onSelectSettingsPage = vi.fn<NonNullable<AppSidebarProps['onSelectSettingsPage']>>()
    renderSidebar({ settingsActive: true, onSelectSettingsPage })
    const search = screen.getByRole('combobox', { name: 'Search settings' })
    await user.type(search, 'prompt cache retention{Enter}')
    expect(screen.getByRole('option', { name: 'Chat' })).toHaveAttribute('aria-selected', 'false')
    expect(onSelectSettingsPage).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ id: 'chat-cache-retention' })
    )
    await user.click(screen.getByRole('button', { name: 'Clear settings search' }))
    expect(search).toHaveFocus()
    expect(search).not.toHaveAttribute('aria-activedescendant')
  })

  it('user navigates settings search when composing text, then only a committed choice opens', async () => {
    const user = userEvent.setup()
    const onSelectSettingsPage = vi.fn<NonNullable<AppSidebarProps['onSelectSettingsPage']>>()
    const onBackFromSettings = vi.fn<() => void>()
    renderSidebar({
      settingsActive: true,
      settingsPage: 'general',
      onSelectSettingsPage,
      onBackFromSettings
    })

    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    const search = screen.getByRole('combobox', { name: 'Search settings' })
    expect(search).toHaveFocus()

    await user.type(search, 'auto-compaction')
    const match = screen.getByRole('option', { name: /Auto-compaction threshold/ })
    fireEvent.keyDown(search, { key: 'ArrowDown', isComposing: true })
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true })
    expect(onSelectSettingsPage).not.toHaveBeenCalled()
    expect(search).toHaveValue('auto-compaction')

    await user.keyboard('{ArrowDown}')
    expect(match).toHaveAttribute('aria-selected', 'true')
    expect(search).toHaveAttribute('aria-activedescendant', match.id)
    await user.keyboard('{Enter}')
    expect(onSelectSettingsPage).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ id: 'chat-compaction', anchor: 'settings-chat-context' })
    )

    await user.keyboard('{Escape}')
    expect(search).toHaveValue('')
    expect(onBackFromSettings).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(onBackFromSettings).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'user leaves when deleting with reduced motion=%s, then can retry on return',
    async (reducedMotion) => {
      // jsdom does not expose the OS motion preference or deliver CSS animation events.
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: reducedMotion && query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: vi.fn<MediaQueryList['addEventListener']>(),
        removeEventListener: vi.fn<MediaQueryList['removeEventListener']>()
      }))
      const user = userEvent.setup()
      const pending = Promise.withResolvers<void>()
      const remove = vi
        .fn<AppSidebarProps['onDeleteConversation']>()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue(undefined)
      const view = (settingsActive: boolean) => (
        <SidebarProvider>
          <AppSidebar
            {...sidebarProps}
            settingsActive={settingsActive}
            onDeleteConversation={remove}
          />
        </SidebarProvider>
      )
      const { rerender } = render(view(false))
      const requestDelete = async (): Promise<void> => {
        fireEvent.contextMenu(screen.getByRole('button', { name: 'First conversation' }))
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
      }
      const confirm = async (): Promise<void> => {
        await requestDelete()
        await user.click(
          within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete chat' })
        )
      }
      await requestDelete()
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(remove).not.toHaveBeenCalled()
      await confirm()
      expect(screen.getByRole('status', { name: 'Deleting chat' })).toBeVisible()
      expect(screen.getByRole('button', { name: 'First conversation' })).toBeDisabled()
      rerender(view(true))
      expect(remove).toHaveBeenCalledOnce()
      expect(remove).toHaveBeenCalledWith('conversation-1')
      await act(async () => pending.reject(new Error('Delete failed. Try again.')))
      rerender(view(false))
      expect(screen.getByRole('alert')).toHaveTextContent('Delete failed. Try again.')
      expect(screen.getByRole('button', { name: 'First conversation' })).toBeEnabled()
      await confirm()
      expect(remove).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    }
  )

  it('user opens command palette when switching between chat and settings, then quick actions adapt and deep hits align trailing metadata', async () => {
    const user = userEvent.setup()
    const onOpenSettings = vi.fn<() => void>()
    const onBackFromSettings = vi.fn<() => void>()
    const { rerender } = renderSidebar({
      onOpenSettings,
      onBackFromSettings,
      settingsActive: false
    })

    // Settings footer button carries its shortcut keycap while keeping exact accessible name.
    const settingsButton = screen.getByRole('button', { name: 'Settings' })
    expect(settingsButton).toHaveTextContent('⌘ ,')

    await user.click(screen.getByRole('button', { name: 'Search chats' }))
    expect(screen.getByRole('option', { name: /Open Settings/ })).toBeVisible()
    expect(screen.queryByRole('option', { name: /Back to chat/ })).not.toBeInTheDocument()

    // Chat rows include a leading icon so every group shares one vertical text spine.
    const chatOption = screen.getByRole('option', { name: /First conversation/ })
    expect(chatOption.querySelector('svg')).not.toBeNull()

    // Toggle sidebar quick action toggles sidebar state and closes the palette.
    const sidebar = screen.getByLabelText('Sidebar')
    expect(sidebar).not.toHaveAttribute('inert')
    await user.click(screen.getByRole('option', { name: /Toggle sidebar/ }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(sidebar).toHaveAttribute('inert')

    // Deep settings hits tag trailing metadata with data-slot="command-shortcut" to suppress phantom CheckIcon.
    await user.click(screen.getByRole('button', { name: 'Search chats' }))
    await user.type(screen.getByRole('combobox'), 'mxc')
    const deepHitOption = screen.getByRole('option', { name: /OS sandbox & network allowlist/ })
    const meta = deepHitOption.querySelector('[data-slot="command-shortcut"]')
    expect(meta).not.toBeNull()
    expect(meta).toHaveClass('app-sidebar__search-command-meta')

    await user.keyboard('{Escape}')

    // In Settings, Open Settings swaps to Back to chat and invokes onBackFromSettings.
    rerender(
      <SidebarProvider>
        <AppSidebar
          {...sidebarProps}
          onBackFromSettings={onBackFromSettings}
          onOpenSettings={onOpenSettings}
          settingsActive
        />
      </SidebarProvider>
    )
    await user.click(screen.getByRole('button', { name: 'Search chats' }))
    expect(screen.queryByRole('option', { name: /Open Settings/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: /Back to chat/ }))
    expect(onBackFromSettings).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('user navigates settings search when a stationary pointer sits over results, then only pointer movement changes active selection', async () => {
    const user = userEvent.setup()
    renderSidebar({ settingsActive: true })

    const search = screen.getByRole('combobox', { name: 'Search settings' })
    expect(search).toHaveAttribute('placeholder', 'Search settings…')
    await user.type(search, 'chat')

    const options = screen.getAllByRole('option')
    expect(options.length).toBeGreaterThan(1)
    const first = options[0]
    const second = options[1]
    if (!first || !second) throw new Error('Expected at least two settings search results.')

    // Record pointer location on enter, move selection via keyboard, then dispatch stationary pointerMove.
    fireEvent.pointerEnter(screen.getByRole('listbox', { name: 'Settings search results' }), {
      clientX: 40,
      clientY: 80
    })
    await user.keyboard('{ArrowDown}')
    expect(second).toHaveAttribute('aria-selected', 'true')

    fireEvent.pointerMove(first, { clientX: 40, clientY: 80 })
    expect(second).toHaveAttribute('aria-selected', 'true')

    // Genuine pointer movement to new coordinates updates selection.
    fireEvent.pointerMove(first, { clientX: 42, clientY: 80 })
    expect(first).toHaveAttribute('aria-selected', 'true')
  })
})
