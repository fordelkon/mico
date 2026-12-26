import { stubWindowApi } from '@renderer/test/window-api'
import type { SessionsAPI } from '@shared/ipc/contracts'
import type { SessionOverview } from '@shared/ipc/schemas/session-actions'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { SessionControls } from './session-controls'

const sessionId = '00000000-0000-4000-8000-000000000001'
const goal = {
  id: 'goal',
  prompt: 'Review the workspace',
  check: 'Result',
  status: 'active',
  turns: 0,
  maxTurns: 5,
  error: null
}
const overview: SessionOverview = {
  branchId: 'main',
  branches: [{ id: 'main', name: 'Main', head: null }],
  plan: {
    sessionId,
    taskGraph: { graphRevision: 0, nodes: [] },
    taskProgress: null,
    constraints: [],
    folds: [],
    taint: { privateDataRead: false, untrustedExternalIngested: false }
  },
  decisions: [],
  interrupted: [],
  runningGoal: null,
  goals: [goal]
}

describe('Session controls', () => {
  it('user chooses Auto run when viewing a goal, then this run requests bounded continuation', async () => {
    const user = userEvent.setup()
    const manage = vi.fn<SessionsAPI['manage']>(async () => overview)
    stubWindowApi({ sessions: { manage } })
    render(<SessionControls sessionId={sessionId} busy={false} />)
    await user.click(screen.getByRole('button', { name: 'Session controls' }))
    await user.click(await screen.findByRole('tab', { name: 'Goals' }))
    await user.click(screen.getByRole('button', { name: 'Auto run' }))
    expect(manage).toHaveBeenLastCalledWith({
      sessionId,
      branchId: 'main',
      action: 'run',
      id: goal.id,
      continuous: true
    })
  })

  it('user opens an empty branch when drafting a fork, then the first message requirement is visible', async () => {
    const user = userEvent.setup()
    stubWindowApi({ sessions: { manage: async () => overview } })
    render(<SessionControls sessionId={sessionId} busy={false} />)
    await user.click(screen.getByRole('button', { name: 'Session controls' }))
    await user.type(await screen.findByLabelText('Branch name'), 'Experiment')
    const create = screen.getByRole('button', { name: 'Create branch' })
    expect(create).toBeDisabled()
    expect(create).toHaveAccessibleDescription(/send.*message/i)
    await user.click(screen.getByRole('tab', { name: 'Plan' }))
    await user.type(screen.getByLabelText('Constraint'), 'Keep my edits')
    await user.click(screen.getByRole('tab', { name: 'Permissions' }))
    expect(screen.getByText('No decisions recorded yet.')).toBeVisible()
    await user.click(screen.getByRole('tab', { name: 'Plan' }))
    expect(screen.getByLabelText('Constraint')).toHaveValue('Keep my edits')
  })

  it('user hides running research when switching tasks, then reopening lets them stop it and see the final status', async () => {
    const user = userEvent.setup()
    const run = Promise.withResolvers<SessionOverview>()
    const stop = Promise.withResolvers<SessionOverview>()
    const manage = vi.fn<SessionsAPI['manage']>(async (request) => {
      if (request.action === 'run') return run.promise
      if (request.action === 'stop') return stop.promise
      return overview
    })
    stubWindowApi({ sessions: { manage } })
    const onReload = vi.fn<(id: string) => void>()
    render(<SessionControls sessionId={sessionId} busy={false} onReload={onReload} />)
    const controls = screen.getByRole('button', { name: 'Session controls' })
    await user.click(controls)
    await user.click(await screen.findByRole('tab', { name: 'Goals' }))
    await user.click(screen.getByRole('button', { name: 'Run once' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.click(controls)
    expect(screen.getByRole('tab', { name: 'Goals' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('button', { name: 'Run once' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Stop' }))
    expect(manage).toHaveBeenLastCalledWith({
      sessionId,
      branchId: 'main',
      action: 'stop',
      id: goal.id
    })
    expect(screen.getByRole('button', { name: /stopp/i })).toBeDisabled()
    await act(async () =>
      run.resolve({ ...overview, goals: [{ ...goal, status: 'cancelled', turns: 1 }] })
    )
    await act(async () => stop.resolve({ ...overview, runningGoal: goal.id }))
    expect(screen.getByText(/cancelled.*1 of 5/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(onReload).toHaveBeenCalledExactlyOnceWith(sessionId)
  })

  it('user returns to a running goal when another conversation was open, then progress and results stay with the original chat', async () => {
    const user = userEvent.setup()
    const run = Promise.withResolvers<SessionOverview>()
    const second = '00000000-0000-4000-8000-000000000002'
    const manage = vi
      .fn<SessionsAPI['manage']>()
      .mockResolvedValueOnce(overview)
      .mockReturnValueOnce(run.promise)
      .mockResolvedValueOnce({
        ...overview,
        goals: [],
        plan: { ...overview.plan, sessionId: second }
      })
      .mockResolvedValueOnce({ ...overview, runningGoal: goal.id })
    stubWindowApi({ sessions: { manage } })
    const { rerender } = render(
      <SessionControls key={sessionId} sessionId={sessionId} busy={false} />
    )
    const open = async () => user.click(screen.getByRole('button', { name: 'Session controls' }))
    await open()
    await user.click(await screen.findByRole('tab', { name: 'Goals' }))
    await user.click(screen.getByRole('button', { name: 'Run once' }))
    rerender(<SessionControls key={second} sessionId={second} busy={false} />)
    await open()
    expect(await screen.findByRole('tab', { name: 'Branches' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.queryByText(/research in progress/i)).toBeNull()
    rerender(<SessionControls key={sessionId} sessionId={sessionId} busy={false} />)
    await open()
    expect(await screen.findByRole('tab', { name: 'Goals' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
    await act(async () =>
      run.resolve({ ...overview, goals: [{ ...goal, status: 'completed', turns: 1 }] })
    )
    expect(screen.getByText(/completed.*1 of 5/)).toBeVisible()
  })
})
