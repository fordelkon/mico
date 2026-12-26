import { resetTerminalStoreForTests } from '@renderer/stores'
import { stubWindowApi } from '@renderer/test/window-api'
import type { TerminalAPI } from '@shared/ipc/contracts'
import type { TerminalEvent, TerminalSessionSummary } from '@shared/ipc/schemas/terminal'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readXtermTheme, TerminalTab } from './terminal-tab'

interface TerminalStubDriver {
  readonly api: TerminalAPI
  readonly emit: (event: TerminalEvent) => void
  readonly list: ReturnType<typeof vi.fn<TerminalAPI['list']>>
  readonly create: ReturnType<typeof vi.fn<TerminalAPI['create']>>
  readonly attach: ReturnType<typeof vi.fn<TerminalAPI['attach']>>
  readonly write: ReturnType<typeof vi.fn<TerminalAPI['write']>>
  readonly resize: ReturnType<typeof vi.fn<TerminalAPI['resize']>>
  readonly kill: ReturnType<typeof vi.fn<TerminalAPI['kill']>>
  readonly restart: ReturnType<typeof vi.fn<TerminalAPI['restart']>>
}

function createTerminalSession(
  overrides: Partial<TerminalSessionSummary> & Pick<TerminalSessionSummary, 'id' | 'name'>
): TerminalSessionSummary {
  return {
    projectId: 'proj-1',
    status: 'connected',
    exitCode: null,
    createdAt: 1_700_000_000_000,
    ...overrides
  }
}

function createTerminalDriver(
  initialSessions: readonly TerminalSessionSummary[] = []
): TerminalStubDriver {
  const listeners = new Set<(event: TerminalEvent) => void>()
  let nextIndex = initialSessions.length

  const list = vi.fn<TerminalAPI['list']>().mockResolvedValue({ sessions: [...initialSessions] })
  const create = vi.fn<TerminalAPI['create']>().mockImplementation(async ({ projectId, name }) => {
    nextIndex += 1
    const session = createTerminalSession({
      id: `term-${nextIndex}`,
      projectId,
      name: name ?? `Terminal ${nextIndex}`
    })
    return { session, scrollback: '' }
  })
  const attach = vi.fn<TerminalAPI['attach']>().mockImplementation(async (sessionId) => {
    const existing = initialSessions.find((item) => item.id === sessionId)
    return {
      session:
        existing ??
        createTerminalSession({
          id: sessionId,
          name: 'Terminal 1'
        }),
      scrollback: 'restored-output\r\n'
    }
  })
  const write = vi.fn<TerminalAPI['write']>().mockResolvedValue(undefined)
  const resize = vi.fn<TerminalAPI['resize']>().mockResolvedValue(undefined)
  const kill = vi.fn<TerminalAPI['kill']>().mockResolvedValue(undefined)
  const restart = vi.fn<TerminalAPI['restart']>().mockImplementation(async (sessionId) => {
    const existing = initialSessions.find((item) => item.id === sessionId)
    return {
      session: createTerminalSession({
        id: sessionId,
        name: existing?.name ?? 'Terminal 1',
        status: 'connected',
        exitCode: null
      }),
      scrollback: ''
    }
  })
  const onEvent: TerminalAPI['onEvent'] = (listener) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    api: { list, create, attach, write, resize, kill, restart, onEvent },
    emit: (event) => {
      for (const listener of listeners) {
        listener(event)
      }
    },
    list,
    create,
    attach,
    write,
    resize,
    kill,
    restart
  }
}

describe('TerminalTab', () => {
  beforeEach(() => {
    resetTerminalStoreForTests()
  })

  afterEach(() => {
    cleanup()
    resetTerminalStoreForTests()
  })

  it('user opens Terminal when no workspace is bound, then an empty state explains how to bind one', () => {
    const { container } = render(<TerminalTab active={true} projectId={null} />)

    expect(screen.getByText('No workspace bound')).toBeVisible()
    expect(screen.getByText('Bind a workspace to open an in-app terminal.')).toBeVisible()
    expect(container.textContent).not.toContain('·')
  })

  it('user opens Terminal when a workspace has no sessions, then one shell starts and reports connected status', async () => {
    const user = userEvent.setup()
    const driver = createTerminalDriver()
    const onRunningCountChange = vi.fn<(count: number) => void>()
    const onOpenExternalTerminal = vi.fn<() => void>()
    stubWindowApi({ terminal: driver.api })

    const { container } = render(
      <TerminalTab
        active={true}
        externalTerminalLabel="Ghostty"
        projectId="proj-1"
        onOpenExternalTerminal={onOpenExternalTerminal}
        onRunningCountChange={onRunningCountChange}
      />
    )

    const tabButton = await screen.findByRole('button', { name: 'Terminal 1' })
    expect(tabButton).toHaveAttribute('aria-current', 'true')
    expect(driver.list).toHaveBeenCalledWith('proj-1')
    expect(driver.create).toHaveBeenCalledTimes(1)
    expect(driver.create).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'proj-1' }))
    expect(screen.getByRole('status')).toHaveTextContent('Connected')
    await waitFor(() => expect(onRunningCountChange).toHaveBeenLastCalledWith(1))

    await user.click(screen.getByRole('button', { name: 'Open in Ghostty' }))
    expect(onOpenExternalTerminal).toHaveBeenCalledOnce()
    expect(container.textContent).not.toContain('·')
  })

  it('user manages sessions when shells attach, exit, restart, and close, then controls and counts stay accurate', async () => {
    const user = userEvent.setup()
    const existing = createTerminalSession({ id: 'term-1', name: 'Terminal 1' })
    const driver = createTerminalDriver([existing])
    const onRunningCountChange = vi.fn<(count: number) => void>()
    stubWindowApi({ terminal: driver.api })

    const { container } = render(
      <TerminalTab active={true} projectId="proj-1" onRunningCountChange={onRunningCountChange} />
    )

    expect(await screen.findByRole('button', { name: 'Terminal 1' })).toHaveAttribute(
      'aria-current',
      'true'
    )
    await waitFor(() => expect(driver.attach).toHaveBeenCalledWith('term-1'))
    expect(driver.create).not.toHaveBeenCalled()
    await waitFor(() => expect(onRunningCountChange).toHaveBeenLastCalledWith(1))

    // Create a second session via + button.
    await user.click(screen.getByRole('button', { name: 'New terminal' }))
    expect(await screen.findByRole('button', { name: 'Terminal 2' })).toHaveAttribute(
      'aria-current',
      'true'
    )
    await waitFor(() => expect(onRunningCountChange).toHaveBeenLastCalledWith(2))

    // Switch back to Terminal 1 without re-attaching an already attached session.
    await user.click(screen.getByRole('button', { name: 'Terminal 1' }))
    expect(screen.getByRole('button', { name: 'Terminal 1' })).toHaveAttribute(
      'aria-current',
      'true'
    )
    expect(driver.attach).toHaveBeenCalledTimes(1)

    // Exit event transitions active session to Exited, shows footer banner, and decrements running count.
    act(() => {
      driver.emit({ type: 'exit', sessionId: 'term-1', exitCode: 1 })
    })
    expect(screen.getByRole('status')).toHaveTextContent('Exited')
    const exitedBanner = screen.getByRole('region', { name: 'Exited terminal actions' })
    expect(exitedBanner).toHaveTextContent('Process exited (code 1)')
    expect(container.textContent).not.toContain('·')
    await waitFor(() => expect(onRunningCountChange).toHaveBeenLastCalledWith(1))

    // Restarting from the 1-click footer banner restores Connected state and hides the banner.
    await user.click(screen.getByRole('button', { name: 'Restart' }))
    expect(driver.restart).toHaveBeenCalledWith('term-1')
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Connected'))
    expect(
      screen.queryByRole('region', { name: 'Exited terminal actions' })
    ).not.toBeInTheDocument()
    await waitFor(() => expect(onRunningCountChange).toHaveBeenLastCalledWith(2))

    // Clear terminal toolbar button stays available while active.
    await user.click(screen.getByRole('button', { name: 'Clear terminal' }))
    expect(screen.getByRole('status')).toHaveTextContent('Connected')

    // Closing both sessions ends in the calm empty state without auto-recreating.
    await user.click(screen.getByRole('button', { name: 'Close Terminal 1' }))
    expect(driver.kill).toHaveBeenCalledWith('term-1')
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Terminal 1' })).not.toBeInTheDocument()
    )
    expect(screen.getByRole('button', { name: 'Terminal 2' })).toHaveAttribute(
      'aria-current',
      'true'
    )

    await user.click(screen.getByRole('button', { name: 'Close Terminal 2' }))
    expect(driver.kill).toHaveBeenCalledWith('term-2')
    expect(await screen.findByText('No active terminal')).toBeVisible()
    await waitFor(() => expect(onRunningCountChange).toHaveBeenLastCalledWith(0))
    expect(driver.create).toHaveBeenCalledTimes(1)

    // Explicit Create terminal spawns a new shell again.
    await user.click(screen.getByRole('button', { name: 'Create terminal' }))
    expect(await screen.findByRole('button', { name: 'Terminal 3' })).toBeVisible()
    expect(container.textContent).not.toContain('·')
  })

  it('user retries Terminal startup when shell creation fails, then the alert clears and the terminal connects', async () => {
    const user = userEvent.setup()
    const driver = createTerminalDriver()
    driver.create.mockRejectedValueOnce(new Error('Shell launch failed')).mockResolvedValueOnce({
      session: createTerminalSession({ id: 'term-retry', name: 'Terminal 1' }),
      scrollback: ''
    })
    stubWindowApi({ terminal: driver.api })

    render(<TerminalTab active={true} projectId="proj-1" />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Shell launch failed')

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Terminal 1' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Connected')
  })

  it('user closes an exited terminal from the footer banner when process finishes, then the session terminates', async () => {
    const user = userEvent.setup()
    const existing = createTerminalSession({
      id: 'term-done',
      name: 'Terminal 1',
      status: 'exited',
      exitCode: 0
    })
    const driver = createTerminalDriver([existing])
    stubWindowApi({ terminal: driver.api })

    render(<TerminalTab active={true} projectId="proj-1" />)

    const banner = await screen.findByRole('region', { name: 'Exited terminal actions' })
    expect(banner).toHaveTextContent('Process exited (code 0)')

    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(driver.kill).toHaveBeenCalledWith('term-done')
    expect(await screen.findByText('No active terminal')).toBeVisible()
  })

  it('user renders terminal in light and dark themes when semantic Looseleaf tokens are set, then all 16 ANSI colors stay distinct', () => {
    const root = document.documentElement
    const setTokens = (tokens: Record<string, string>): void => {
      for (const [name, value] of Object.entries(tokens)) {
        root.style.setProperty(name, value)
      }
    }
    const clearTokens = (names: readonly string[]): void => {
      for (const name of names) {
        root.style.removeProperty(name)
      }
    }

    const lightTokens = {
      '--surface-code-body': '#f5f4ed',
      '--foreground': '#141413',
      '--text-secondary': '#3d3d3a',
      '--text-tertiary': '#6d6c66',
      '--text-inverse': '#ffffff',
      '--surface-primary': '#ffffff',
      '--surface-tertiary': '#faf9f5',
      '--surface-active': '#e6e4db',
      '--brand': '#d97757',
      '--destructive': '#7f2c28',
      '--success': '#2f6b45',
      '--warning': '#9a5b13',
      '--ll-tomato': '#e8483a',
      '--ll-grass': '#5db85c',
      '--ll-tangerine': '#f59a2f',
      '--ll-lemon': '#fbd63a',
      '--ll-sky': '#4aa8e8',
      '--ll-grape': '#8f6fd6',
      '--ll-bubblegum': '#f38bb8',
      '--ll-teal': '#2fb1a3'
    } as const satisfies Record<string, string>

    const darkTokens = {
      '--surface-code-body': '#1c1c1a',
      '--foreground': '#faf9f5',
      '--text-secondary': '#c2c0b6',
      '--text-tertiary': '#9c9a92',
      '--text-inverse': '#141413',
      '--surface-primary': '#30302e',
      '--surface-tertiary': '#141413',
      '--surface-active': '#3d3d3a',
      '--brand': '#d97757',
      '--destructive': '#ee8884',
      '--success': '#7ec699',
      '--warning': '#e5b567',
      '--ll-tomato': '#f0746a',
      '--ll-grass': '#7ec699',
      '--ll-tangerine': '#f4ae5c',
      '--ll-lemon': '#ebd066',
      '--ll-sky': '#74bbf0',
      '--ll-grape': '#ae94e8',
      '--ll-bubblegum': '#f2a4c7',
      '--ll-teal': '#64c7bc'
    } as const satisfies Record<string, string>

    try {
      root.classList.remove('dark')
      setTokens(lightTokens)
      const lightTheme = readXtermTheme()
      const lightAnsi = [
        lightTheme.black,
        lightTheme.red,
        lightTheme.green,
        lightTheme.yellow,
        lightTheme.blue,
        lightTheme.magenta,
        lightTheme.cyan,
        lightTheme.white,
        lightTheme.brightBlack,
        lightTheme.brightRed,
        lightTheme.brightGreen,
        lightTheme.brightYellow,
        lightTheme.brightBlue,
        lightTheme.brightMagenta,
        lightTheme.brightCyan,
        lightTheme.brightWhite
      ]
      expect(lightTheme.black).not.toBe(lightTheme.white)
      expect(lightTheme.brightBlack).not.toBe(lightTheme.brightWhite)
      expect(lightTheme.blue).not.toBe(lightTheme.magenta)
      expect(lightTheme.green).not.toBe(lightTheme.cyan)
      expect(new Set(lightAnsi.filter(Boolean)).size).toBe(16)

      root.classList.add('dark')
      setTokens(darkTokens)
      const darkTheme = readXtermTheme()
      const darkAnsi = [
        darkTheme.black,
        darkTheme.red,
        darkTheme.green,
        darkTheme.yellow,
        darkTheme.blue,
        darkTheme.magenta,
        darkTheme.cyan,
        darkTheme.white,
        darkTheme.brightBlack,
        darkTheme.brightRed,
        darkTheme.brightGreen,
        darkTheme.brightYellow,
        darkTheme.brightBlue,
        darkTheme.brightMagenta,
        darkTheme.brightCyan,
        darkTheme.brightWhite
      ]
      expect(darkTheme.black).not.toBe(darkTheme.white)
      expect(darkTheme.brightBlack).not.toBe(darkTheme.brightWhite)
      expect(darkTheme.blue).not.toBe(darkTheme.magenta)
      expect(darkTheme.green).not.toBe(darkTheme.cyan)
      expect(new Set(darkAnsi.filter(Boolean)).size).toBe(16)
    } finally {
      root.classList.remove('dark')
      clearTokens(Object.keys(lightTokens))
    }
  })
})
