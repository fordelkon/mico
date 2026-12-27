import type { ApprovalMode, SandboxMode, SessionExecutionModes } from '@mico/protocol'
import { stubWindowApi } from '@renderer/test/window-api'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ComposerPermissionSelector } from './composer-permission-selector'

function SelectorHarness({
  initialSandbox = 'workspace-write',
  initialApproval = 'ask',
  disabled = false,
  onChange
}: {
  initialSandbox?: SandboxMode
  initialApproval?: ApprovalMode
  disabled?: boolean
  onChange?: (patch: Partial<SessionExecutionModes>) => void
}): React.JSX.Element {
  const [sandboxMode, setSandboxMode] = React.useState<SandboxMode>(initialSandbox)
  const [approvalMode, setApprovalMode] = React.useState<ApprovalMode>(initialApproval)
  return (
    <ComposerPermissionSelector
      approvalMode={approvalMode}
      disabled={disabled}
      onChange={(patch) => {
        if (patch.sandboxMode !== undefined) setSandboxMode(patch.sandboxMode)
        if (patch.approvalMode !== undefined) setApprovalMode(patch.approvalMode)
        onChange?.(patch)
      }}
      sandboxMode={sandboxMode}
    />
  )
}

describe('ComposerPermissionSelector', () => {
  it('user sees Deny selected when opening a noninteractive session, then can switch back to Request', async () => {
    const user = userEvent.setup()
    render(<SelectorHarness initialApproval="dont-ask" />)
    await user.click(screen.getByRole('button', { name: /Workspace · Deny/ }))
    const deny = screen.getByRole('menuitemradio', { name: 'Deny', checked: true })
    expect(deny).toHaveAttribute('aria-disabled', 'true')
    expect(deny).toHaveAccessibleDescription(/Reject requests/)
    await user.click(screen.getByRole('menuitemradio', { name: 'Request' }))
    await user.click(screen.getByRole('button', { name: /Workspace · Request/ }))
    expect(screen.queryByRole('menuitemradio', { name: 'Deny' })).not.toBeInTheDocument()
  })

  it('user selects orthogonal containment and approval modes when opening the menu, then the trigger displays the concise pair', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn<(patch: Partial<SessionExecutionModes>) => void>()
    render(<SelectorHarness onChange={onChange} />)

    const trigger = screen.getByRole('button', { name: 'Tool permissions: Workspace · Request' })
    expect(trigger).toHaveTextContent('Workspace · Request')
    expect(trigger).toHaveClass('rounded-lg')
    expect(trigger).not.toHaveClass('rounded-full')

    await user.click(trigger)
    expect(screen.getByText('Access')).toBeVisible()
    expect(screen.getByRole('group', { name: 'Approval' })).toBeVisible()
    await user.click(screen.getByRole('menuitemradio', { name: 'Auto' }))
    expect(onChange).toHaveBeenLastCalledWith({ approvalMode: 'auto' })
    expect(screen.getByRole('button', { name: 'Tool permissions: Workspace · Auto' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Tool permissions: Workspace · Auto' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Read-only' }))
    expect(onChange).toHaveBeenLastCalledWith({ sandboxMode: 'read-only' })

    await user.click(screen.getByRole('button', { name: 'Tool permissions: Read-only · Auto' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Plan' }))
    expect(onChange).toHaveBeenLastCalledWith({ approvalMode: 'plan' })
    expect(screen.getByRole('button', { name: 'Tool permissions: Read-only · Plan' })).toBeVisible()
  })

  it('user selects Turbo when using Full access, then the menu explains the missing isolation', async () => {
    const user = userEvent.setup()
    render(<SelectorHarness initialApproval="auto" initialSandbox="workspace-write" />)

    await user.click(screen.getByRole('button', { name: 'Tool permissions: Workspace · Auto' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Full' }))

    const fullTrigger = screen.getByRole('button', { name: 'Tool permissions: Full · Auto' })
    expect(fullTrigger).toHaveAttribute('data-sandbox-mode', 'full-access')
    expect(fullTrigger.className).toContain('text-warning')

    await user.click(fullTrigger)
    expect(screen.getByText(/without a sandbox/i)).toBeVisible()
    const turbo = screen.getByRole('menuitemradio', { name: 'Turbo' })
    expect(turbo).toHaveAccessibleDescription(/sandbox/i)
    await user.click(turbo)
    await user.click(screen.getByRole('button', { name: 'Tool permissions: Full · Turbo' }))
    expect(screen.getByRole('menuitemradio', { name: 'Turbo', checked: true })).toBeVisible()
    expect(screen.getByText(/Turbo asks before running/i)).toBeVisible()
  })

  it('user opens Turbo when the OS sandbox is unavailable, then sees the limit and can switch back', async () => {
    const user = userEvent.setup()
    stubWindowApi({
      systemSettings: {
        manage: async () => ({
          kind: 'about',
          version: '1',
          platform: 'win32',
          electron: '1',
          chrome: '1',
          node: '1',
          bashSandbox: 'none'
        })
      }
    })
    render(<SelectorHarness initialApproval="turbo" />)
    await user.click(screen.getByRole('button', { name: 'Tool permissions: Workspace · Turbo' }))
    expect(await screen.findByRole('status')).toHaveTextContent(/Turbo asks before running/i)
    await user.click(screen.getByRole('menuitemradio', { name: 'Request' }))
    expect(
      screen.getByRole('button', { name: 'Tool permissions: Workspace · Request' })
    ).toBeVisible()
  })
})
