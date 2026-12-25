import { stubWindowApi } from '@renderer/test/window-api'
import type { TerminalAPI } from '@shared/ipc/contracts'
import type { TerminalEvent, TerminalSessionSummary } from '@shared/ipc/schemas/terminal'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { TerminalTab } from './terminal-tab'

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

    // Exit event transitions active session to Exited and decrements running count.
    act(() => {
      driver.emit({ type: 'exit', sessionId: 'term-1', exitCode: 1 })
    })
    expect(screen.getByRole('status')).toHaveTextContent('Exited')
    await waitFor(() => expect(onRunningCountChange).toHaveBeenLastCalledWith(1))

    // Restarting restores Connected state and running count.
    await user.click(screen.getByRole('button', { name: 'Restart terminal' }))
    expect(driver.restart).toHaveBeenCalledWith('term-1')
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Connected'))
    await waitFor(() => expect(onRunningCountChange).toHaveBeenLastCalledWith(2))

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
})
