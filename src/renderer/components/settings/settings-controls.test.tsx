import { Button, Toggle } from '@mico/ui'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { SettingsRangeSlider } from './settings-controls'
import { SettingsRow } from './settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsCardAlert,
  SettingsDetails,
  SettingsPageShell
} from './settings-shell'

describe('SettingsRow', () => {
  it('user clicks row whitespace, label, switch, or help tip when toggling a setting, then only valid clicks toggle once', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn<(checked: boolean) => void>()

    function ToggleRowHarness(): React.JSX.Element {
      const [checked, setChecked] = React.useState(false)
      return (
        <SettingsRow
          help="Applies immediately."
          htmlFor="row-demo-toggle"
          title="Keep awake"
          tooltip="Prevents system sleep while active."
        >
          <Toggle
            aria-label="Keep awake"
            checked={checked}
            id="row-demo-toggle"
            onCheckedChange={(next) => {
              onCheckedChange(next)
              setChecked(next)
            }}
          />
        </SettingsRow>
      )
    }

    render(<ToggleRowHarness />)

    const toggle = screen.getByRole('switch', { name: 'Keep awake' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')

    // Clicking non-interactive row help toggles once via full-row clickability.
    await user.click(screen.getByText('Applies immediately.'))
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(onCheckedChange).toHaveBeenCalledTimes(1)

    // Clicking the label toggles once via native htmlFor without double-firing.
    await user.click(screen.getByText('Keep awake'))
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(onCheckedChange).toHaveBeenCalledTimes(2)

    // Clicking the switch directly toggles once.
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(onCheckedChange).toHaveBeenCalledTimes(3)

    // Clicking the info help tip does not toggle the switch.
    await user.click(screen.getByRole('button', { name: 'About Keep awake' }))
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(onCheckedChange).toHaveBeenCalledTimes(3)
  })

  it('user clicks row whitespace when htmlFor targets a text input, then focus moves to the input', async () => {
    const user = userEvent.setup()

    render(
      <SettingsRow help="Optional suffix." htmlFor="row-demo-input" title="Branch prefix">
        <input aria-label="Branch prefix" id="row-demo-input" type="text" />
      </SettingsRow>
    )

    await user.click(screen.getByText('Optional suffix.'))
    expect(screen.getByRole('textbox', { name: 'Branch prefix' })).toHaveFocus()
  })

  it('user resets steps when multiple controls have defaults, then only the named control resets', async () => {
    const user = userEvent.setup()
    const resetSteps = vi.fn<() => void>()
    const resetTime = vi.fn<() => void>()
    render(
      <>
        <SettingsRow title="Steps" onReset={resetSteps}>
          5
        </SettingsRow>
        <SettingsRow title="Seconds" onReset={resetTime}>
          120
        </SettingsRow>
      </>
    )
    await user.click(screen.getByRole('button', { name: 'Reset Steps to default' }))
    expect(resetSteps).toHaveBeenCalledOnce()
    expect(resetTime).not.toHaveBeenCalled()
  })
})

describe('SettingsAdvancedDisclosure and SettingsCardAlert', () => {
  it('user receives feedback when a setting changes, then only errors interrupt reading', () => {
    render(
      <>
        <SettingsCardAlert variant="info">Available offline</SettingsCardAlert>
        <SettingsAlert variant="success">Changes saved</SettingsAlert>
        <SettingsCardAlert>Could not connect</SettingsCardAlert>
      </>
    )

    expect(screen.getByRole('note')).toHaveTextContent('Available offline')
    expect(screen.getByRole('status')).toHaveTextContent('Changes saved')
    expect(screen.getByRole('alert')).toHaveTextContent('Could not connect')
  })

  it('user opens and collapses advanced settings when values are default or customized, then counts show only while collapsed', async () => {
    const user = userEvent.setup()
    const onReset = vi.fn<() => void>()

    const { rerender } = render(
      <SettingsAdvancedDisclosure customizedCount={0} defaultOpen={false} onReset={onReset}>
        <div>Advanced body</div>
      </SettingsAdvancedDisclosure>
    )

    expect(screen.queryByText('Default')).toBeNull()

    rerender(
      <SettingsAdvancedDisclosure customizedCount={2} defaultOpen={false} onReset={onReset}>
        <div>Advanced body</div>
      </SettingsAdvancedDisclosure>
    )

    const trigger = screen.getByRole('button', { name: /Advanced/ })
    expect(trigger).toHaveTextContent('2 changed')

    await user.click(trigger)
    expect(trigger).not.toHaveTextContent('2 changed')
    expect(screen.getByText('Advanced body')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Reset advanced' }))
    expect(onReset).toHaveBeenCalledOnce()
  })

  it('user sees a card alert when an error has a title and action, then semantics and action work cleanly', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn<() => void>()

    render(
      <SettingsCardAlert
        action={
          <Button ink={false} onClick={onRetry} size="xs" variant="outline">
            Retry
          </Button>
        }
        title="Sync issue"
        variant="warning"
      >
        Connection timed out.
      </SettingsCardAlert>
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Sync issue')
    expect(alert).toHaveTextContent('Connection timed out.')

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('user clicks slider row when valueLabel is an input, then label focuses slider and layout stays valid', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn<(value: number) => void>()

    render(
      <SettingsRow htmlFor="demo-range-slider" title="Reply size">
        <SettingsRangeSlider
          aria-label="Reply size"
          id="demo-range-slider"
          max={22}
          min={13}
          onValueChange={onValueChange}
          step={0.5}
          value={15.5}
          valueLabel={<input aria-label="Exact size" defaultValue="15.5" type="number" />}
        />
      </SettingsRow>
    )

    const exactInput = screen.getByRole('spinbutton', { name: 'Exact size' })
    expect(exactInput.parentElement?.tagName).toBe('DIV')

    await user.click(screen.getByText('Reply size'))
    expect(screen.getByRole('slider', { name: 'Reply size' })).toHaveFocus()
  })

  it('user opens shell and details when viewing wide settings, then header width var and disclosure work', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <SettingsPageShell maxWidthClassName="max-w-5xl" title="Appearance">
        <SettingsDetails summary="2 lint" title="Routing & diagnostics">
          <div>Diagnostic details</div>
        </SettingsDetails>
      </SettingsPageShell>
    )

    const header = container.querySelector('header.workspace-header-safe')
    expect(header).toHaveStyle('--settings-shell-half-max: 32rem')
    expect(header?.querySelector('[data-settings-shell-inner]')).not.toBeNull()

    const trigger = screen.getByRole('button', { name: /Routing & diagnostics/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Diagnostic details')).toBeVisible()
  })
})
