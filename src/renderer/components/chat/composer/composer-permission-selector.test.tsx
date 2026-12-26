import type { ApprovalMode, SandboxMode, SessionExecutionModes } from '@mico/protocol'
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
  it('user selects orthogonal containment and approval modes when opening the menu, then the trigger displays the concise pair', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn<(patch: Partial<SessionExecutionModes>) => void>()
    render(<SelectorHarness onChange={onChange} />)

    const trigger = screen.getByRole('button', { name: 'Tool permissions: Workspace · Ask' })
    expect(trigger).toHaveTextContent('Workspace · Ask')

    await user.click(trigger)
    expect(screen.getByText('Containment')).toBeVisible()
    expect(screen.getByText('Approval')).toBeVisible()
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

  it('user chooses Full containment when changing modes, then the trigger applies a warning tone and warns about Auto fallback', async () => {
    const user = userEvent.setup()
    render(<SelectorHarness initialApproval="auto" initialSandbox="workspace-write" />)

    await user.click(screen.getByRole('button', { name: 'Tool permissions: Workspace · Auto' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Full' }))

    const fullTrigger = screen.getByRole('button', { name: 'Tool permissions: Full · Auto' })
    expect(fullTrigger).toHaveAttribute('data-sandbox-mode', 'full-access')
    expect(fullTrigger.className).toContain('text-warning')

    await user.click(fullTrigger)
    expect(screen.getByText(/Auto requires sandbox containment/i)).toBeVisible()
  })
})
