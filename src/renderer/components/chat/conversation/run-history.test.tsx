import type { RunDiagnostics, SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RunHistory } from './run-history'

const originalApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')

function createRun(overrides: Partial<RunDiagnostics> = {}): RunDiagnostics {
  return {
    attempt: 1,
    elapsedMs: 420,
    modelSteps: 2,
    permissionDenials: 0,
    repeatedFailures: 0,
    reportedTokens: 1_250,
    sampled: false,
    status: 'completed',
    tokenSteps: 2,
    toolCalls: 1,
    toolFailures: 0,
    toolSuccesses: 1,
    turnOrdinal: 1,
    updatesApplied: 0,
    updatesReceived: 0,
    ...overrides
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

describe('RunHistory', () => {
  it('user opens activity when diagnostics are still loading, then sees a loading status until the report resolves', async () => {
    const user = userEvent.setup()
    let resolveReport: ((report: SessionDiagnostics) => void) | undefined
    const diagnostics = vi.fn<(sessionId: string) => Promise<SessionDiagnostics>>(
      () =>
        new Promise<SessionDiagnostics>((resolve) => {
          resolveReport = resolve
        })
    )
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        sessions: { diagnostics }
      }
    })

    render(<RunHistory sessionId="session-1" />)

    await user.click(screen.getByRole('button', { name: 'Activity' }))
    expect(screen.getByRole('status')).toHaveTextContent('Loading activity…')

    await act(async () => {
      resolveReport?.({
        cancelledRuns: 0,
        checkpoints: 1,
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
      })
    })

    expect(screen.queryByText('Loading activity…')).not.toBeInTheDocument()
    const dialog = screen.getByRole('dialog', { name: 'Activity' })
    expect(within(dialog).getByText('No activity yet.')).toBeVisible()
    expect(dialog.textContent).not.toContain('0 failed')
    expect(dialog.textContent).not.toContain('Showing')
  })

  it('user reviews activity when more than five runs exist, then exception badges stand out and Show more expands the list', async () => {
    const user = userEvent.setup()
    const recent: RunDiagnostics[] = [
      createRun({ turnOrdinal: 6, status: 'completed', toolCalls: 0, reportedTokens: null }),
      createRun({
        turnOrdinal: 5,
        attempt: 2,
        status: 'failed',
        toolFailures: 2,
        permissionDenials: 1,
        repeatedFailures: 1
      }),
      createRun({ turnOrdinal: 4, status: 'cancelled' }),
      createRun({ turnOrdinal: 3, status: 'interrupted' }),
      createRun({ turnOrdinal: 2, sampled: true }),
      createRun({ turnOrdinal: 1 })
    ]
    const diagnostics = vi
      .fn<(sessionId: string) => Promise<SessionDiagnostics>>()
      .mockResolvedValue({
        cancelledRuns: 1,
        checkpoints: 1,
        compactionNotices: 0,
        failedRuns: 1,
        interruptedRuns: 1,
        modelSteps: 12,
        recent,
        runs: 6,
        sessionId: '00000000-0000-4000-8000-000000000001',
        toolCalls: 5,
        toolFailures: 2,
        toolSuccesses: 3,
        turns: 6,
        updatesApplied: 0,
        updatesReceived: 0
      })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { diagnostics } }
    })

    render(<RunHistory sessionId="session-1" />)

    await user.click(screen.getByRole('button', { name: 'Activity' }))
    const dialog = await screen.findByRole('dialog', { name: 'Activity' })

    expect(within(dialog).getByText('6 messages')).toBeVisible()
    expect(within(dialog).getByText('1 summary')).toBeVisible()
    expect(within(dialog).getByText('Message 6')).toBeVisible()
    expect(within(dialog).getByText('Retry 1')).toBeVisible()
    expect(within(dialog).getByText('Failed')).toBeVisible()
    expect(within(dialog).getByText('Stopped')).toBeVisible()
    expect(within(dialog).getByText('Interrupted')).toBeVisible()
    expect(within(dialog).getByText('2 failed')).toBeVisible()
    expect(within(dialog).getByText('1 denied')).toBeVisible()
    expect(within(dialog).getByText('1 repeated')).toBeVisible()
    expect(within(dialog).getByText('Partial log')).toBeVisible()
    expect(within(dialog).queryByText('completed', { exact: false })).not.toBeInTheDocument()
    expect(dialog.textContent).not.toContain('Usage unavailable')
    expect(dialog.textContent).not.toContain('·')
    expect(within(dialog).queryByText('Message 1')).not.toBeInTheDocument()
    expect(within(dialog).getByText('Showing 5 of 6')).toBeVisible()

    await user.click(within(dialog).getByRole('button', { name: 'Show more' }))
    expect(within(dialog).getByText('Message 1')).toBeVisible()
    expect(within(dialog).queryByText(/Showing/)).not.toBeInTheDocument()
  })
})
