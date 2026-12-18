import '@testing-library/jest-dom/vitest'

import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RunHistory } from './run-history'

const originalApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')

afterEach(() => {
  if (originalApiDescriptor) {
    Object.defineProperty(window, 'api', originalApiDescriptor)
  } else {
    Reflect.deleteProperty(window, 'api')
  }
  vi.restoreAllMocks()
})

describe('RunHistory', () => {
  it('user opens run history when diagnostics are still loading, then sees a loading status until the report resolves', async () => {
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

    await user.click(screen.getByRole('button', { name: 'Run history' }))
    expect(screen.getByRole('status')).toHaveTextContent('Loading run history…')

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

    expect(screen.queryByText('Loading run history…')).not.toBeInTheDocument()
    expect(screen.getByText('No runs recorded yet.')).toBeVisible()
  })
})
