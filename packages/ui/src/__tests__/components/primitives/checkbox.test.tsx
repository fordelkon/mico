import { Checkbox } from '@mico/ui/components/primitives/checkbox'
import { InkProvider } from '@mico/ui/lib/ink'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'

describe('Checkbox', () => {
  it('user toggles a checkbox when clicking or pressing Space, then checked state, click capture, and touched marker update', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn<(checked: boolean | 'indeterminate') => void>()
    const onClickCapture = vi.fn<(e: React.MouseEvent<HTMLButtonElement>) => void>()

    render(
      <Checkbox
        aria-label="Auto-approve reads"
        onCheckedChange={onCheckedChange}
        onClickCapture={onClickCapture}
      />
    )

    const checkbox = screen.getByRole('checkbox', { name: 'Auto-approve reads' })
    expect(checkbox).not.toBeChecked()

    await user.click(checkbox)
    expect(checkbox).toBeChecked()
    expect(checkbox).toHaveAttribute('data-touched', '')
    expect(onCheckedChange).toHaveBeenLastCalledWith(true)
    expect(onClickCapture).toHaveBeenCalledTimes(1)

    await user.keyboard(' ')
    expect(checkbox).not.toBeChecked()
    expect(onCheckedChange).toHaveBeenLastCalledWith(false)
  })

  it('user views an indeterminate checkbox when mixed state is provided, then aria-checked is mixed and indicator renders', () => {
    render(<Checkbox aria-label="Select all servers" checked="indeterminate" ink={false} />)

    const checkbox = screen.getByRole('checkbox', { name: 'Select all servers' })
    expect(checkbox).toHaveAttribute('aria-checked', 'mixed')
    expect(checkbox).toHaveAttribute('data-state', 'indeterminate')
    expect(checkbox.querySelector('[data-slot="checkbox-indicator"]')).not.toBeNull()
  })

  it('user interacts with a disabled checkbox when clicking it, then checked state does not change', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn<(checked: boolean | 'indeterminate') => void>()

    render(<Checkbox aria-label="Locked setting" disabled onCheckedChange={onCheckedChange} />)

    const checkbox = screen.getByRole('checkbox', { name: 'Locked setting' })
    await user.click(checkbox)
    expect(checkbox).toBeDisabled()
    expect(checkbox).not.toBeChecked()
    expect(onCheckedChange).not.toHaveBeenCalled()
  })

  it('user renders a measured checkbox when inside InkProvider with invalid state, then checkbox SVG layers and focus ring hydrate', () => {
    mockLayoutBox(16, 16)

    render(
      <InkProvider>
        <Checkbox
          aria-label="Accept terms"
          aria-invalid="true"
          data-focus-visible=""
          defaultChecked
          seed="cb1"
        />
      </InkProvider>
    )

    const checkbox = screen.getByRole('checkbox', { name: 'Accept terms' })
    expect(checkbox).toHaveAttribute('data-ink-ready', '')
    expect(checkbox.querySelector('svg[data-ink="checkbox"]')).not.toBeNull()
    expect(checkbox.querySelector('g[data-layer="checked"]')).not.toBeNull()
    expect(checkbox.querySelector('g[data-layer="focus"]')).not.toBeNull()
  })
})
