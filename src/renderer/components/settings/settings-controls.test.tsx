import { Button, Toggle } from '@mico/ui'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SearchableSelectListbox } from './searchable-select-listbox'
import { SettingsNumberInput, SettingsSegmentedControl } from './settings-controls'
import { SettingsRow } from './settings-row'
import { SettingsAdvancedDisclosure, SettingsCardAlert } from './settings-shell'

afterEach(() => {
  vi.useRealTimers()
})

describe('SettingsNumberInput', () => {
  it('user clicks steppers and presses arrow keys when adjusting a timeout, then values clamp and commit', async () => {
    const user = userEvent.setup()
    const committed: Array<number | null> = []

    function Harness(): React.JSX.Element {
      const [timeoutSec, setTimeoutSec] = React.useState<number | null>(30)
      return (
        <SettingsNumberInput
          aria-label="Default shell timeout (seconds)"
          coarseStep={30}
          max={60}
          min={5}
          onCommit={(next) => {
            committed.push(next)
            setTimeoutSec(next)
          }}
          step={5}
          unit="sec"
          value={timeoutSec}
        />
      )
    }

    render(<Harness />)

    const input = screen.getByRole('spinbutton', { name: 'Default shell timeout (seconds)' })
    const inc = screen.getByRole('button', { name: 'Increase Default shell timeout (seconds)' })
    const dec = screen.getByRole('button', { name: 'Decrease Default shell timeout (seconds)' })

    expect(input).toHaveValue('30')
    await user.click(inc)
    expect(input).toHaveValue('35')
    expect(committed.at(-1)).toBe(35)

    // Shift+ArrowUp uses coarseStep and clamps at max.
    input.focus()
    await user.keyboard('{Shift>}{ArrowUp}{/Shift}')
    expect(input).toHaveValue('60')
    expect(inc).toBeDisabled()

    await user.click(dec)
    expect(input).toHaveValue('55')
    expect(inc).toBeEnabled()
  })

  it('user holds a stepper button when dialing a number, then steps repeat smoothly and commit once on release', () => {
    vi.useFakeTimers()
    const onCommit = vi.fn<(next: number | null) => void>()

    render(
      <SettingsNumberInput
        aria-label="Default shell timeout (seconds)"
        max={600}
        min={5}
        onCommit={onCommit}
        step={5}
        unit="sec"
        value={30}
      />
    )

    const input = screen.getByRole('spinbutton', { name: 'Default shell timeout (seconds)' })
    const inc = screen.getByRole('button', { name: 'Increase Default shell timeout (seconds)' })

    fireEvent.pointerDown(inc, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(input).toHaveValue('35')
    expect(onCommit).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(130)
    })
    expect(input).toHaveValue('45')
    expect(onCommit).not.toHaveBeenCalled()

    fireEvent.pointerUp(inc, { button: 0 })
    // Trailing browser click after hold must not add an extra step.
    fireEvent.click(inc)

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(45)
  })

  it('user enters invalid text and blurs when editing a numeric setting, then invalid state shows and reverts safely', async () => {
    const user = userEvent.setup()
    const onCommit = vi.fn<(next: number | null) => void>()

    render(
      <SettingsNumberInput
        aria-label="Default shell timeout (seconds)"
        max={600}
        min={5}
        onCommit={onCommit}
        step={5}
        unit="sec"
        value={30}
      />
    )

    const input = screen.getByRole('spinbutton', { name: 'Default shell timeout (seconds)' })
    await user.clear(input)
    await user.type(input, '2')
    expect(input).toHaveAttribute('aria-invalid', 'true')

    await user.keyboard('{Enter}')
    expect(onCommit).not.toHaveBeenCalled()
    expect(input).toHaveValue('2')

    await user.tab()
    expect(input).toHaveValue('30')
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('user steps and clears a nullable budget cap when starting from Auto, then value commits and resets to null', async () => {
    const user = userEvent.setup()
    const committed: Array<number | null> = []

    function NullableHarness(): React.JSX.Element {
      const [budget, setBudget] = React.useState<number | null>(null)
      return (
        <SettingsNumberInput
          aria-label="Custom input budget cap in tokens"
          clearLabel="Reset input budget cap to Auto"
          coarseStep={32_768}
          emptyStartValue={48_000}
          max={2_000_000}
          min={4_096}
          nullable
          onCommit={(next) => {
            committed.push(next)
            setBudget(next)
          }}
          placeholder="Auto"
          step={4_096}
          unit="tok"
          value={budget}
        />
      )
    }

    render(<NullableHarness />)

    const input = screen.getByRole('spinbutton', { name: 'Custom input budget cap in tokens' })
    const inc = screen.getByRole('button', { name: 'Increase Custom input budget cap in tokens' })
    const dec = screen.getByRole('button', { name: 'Decrease Custom input budget cap in tokens' })

    expect(input).toHaveValue('')
    expect(dec).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Reset input budget cap to Auto' })).toBeNull()

    await user.click(inc)
    expect(input).toHaveValue('48000')
    expect(committed).toEqual([48_000])
    expect(dec).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Reset input budget cap to Auto' }))
    expect(input).toHaveValue('')
    expect(committed).toEqual([48_000, null])
  })

  it('user tabs to the clear button when a nullable number is set, then Enter resets it to null', async () => {
    const user = userEvent.setup()
    const committed: Array<number | null> = []

    function KeyboardClearHarness(): React.JSX.Element {
      const [budget, setBudget] = React.useState<number | null>(48_000)
      return (
        <SettingsNumberInput
          aria-label="Custom input budget cap in tokens"
          clearLabel="Reset input budget cap to Auto"
          max={2_000_000}
          min={4_096}
          nullable
          onCommit={(next) => {
            committed.push(next)
            setBudget(next)
          }}
          placeholder="Auto"
          step={4_096}
          unit="tok"
          value={budget}
        />
      )
    }

    render(<KeyboardClearHarness />)

    const clearButton = screen.getByRole('button', { name: 'Reset input budget cap to Auto' })
    expect(clearButton).toHaveAttribute('tabindex', '0')

    await user.tab()
    expect(clearButton).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(committed).toEqual([null])
    expect(
      screen.getByRole('spinbutton', { name: 'Custom input budget cap in tokens' })
    ).toHaveValue('')
  })

  it('user clicks rapidly while an async save is in flight when incrementing, then every click queues cleanly', async () => {
    const user = userEvent.setup()
    const firstSave = Promise.withResolvers<boolean>()
    const secondSave = Promise.withResolvers<boolean>()
    const savedCalls: Array<number | null> = []

    function AsyncHarness(): React.JSX.Element {
      const [val, setVal] = React.useState<number | null>(30)
      return (
        <SettingsNumberInput
          aria-label="Shell timeout"
          max={600}
          min={5}
          onCommit={async (next) => {
            savedCalls.push(next)
            const gate = savedCalls.length === 1 ? firstSave.promise : secondSave.promise
            const ok = await gate
            if (ok) setVal(next)
            return ok
          }}
          step={5}
          unit="sec"
          value={val}
        />
      )
    }

    render(<AsyncHarness />)

    const input = screen.getByRole('spinbutton', { name: 'Shell timeout' })
    const inc = screen.getByRole('button', { name: 'Increase Shell timeout' })

    await user.click(inc)
    expect(input).toHaveValue('35')
    await user.click(inc)
    expect(input).toHaveValue('40')
    expect(savedCalls).toEqual([35, 40])

    firstSave.resolve(true)
    await Promise.resolve()
    // First IPC returning 35 must not snap display back while 40 is still pending.
    expect(input).toHaveValue('40')

    secondSave.resolve(true)
    await Promise.resolve()
    expect(input).toHaveValue('40')
  })
})

describe('SettingsSegmentedControl', () => {
  it('user clicks another segment when changing an option, then active state updates without re-emitting current value', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn<(next: 'short' | 'long' | 'none') => void>()

    function SegmentedHarness(): React.JSX.Element {
      const [mode, setMode] = React.useState<'short' | 'long' | 'none'>('short')
      return (
        <SettingsSegmentedControl
          aria-label="Cache retention"
          onValueChange={(next) => {
            onValueChange(next)
            setMode(next)
          }}
          options={[
            { value: 'short', label: 'Short' },
            { value: 'long', label: 'Long' },
            { value: 'none', label: 'Off' }
          ]}
          value={mode}
        />
      )
    }

    render(<SegmentedHarness />)

    const shortBtn = screen.getByRole('button', { name: 'Short' })
    const longBtn = screen.getByRole('button', { name: 'Long' })
    expect(shortBtn).toHaveAttribute('aria-pressed', 'true')
    expect(longBtn).toHaveAttribute('aria-pressed', 'false')

    await user.click(shortBtn)
    expect(onValueChange).not.toHaveBeenCalled()

    await user.click(longBtn)
    expect(onValueChange).toHaveBeenCalledWith('long')
    expect(longBtn).toHaveAttribute('aria-pressed', 'true')
    expect(shortBtn).toHaveAttribute('aria-pressed', 'false')
  })
})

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
    await user.click(screen.getByRole('button', { name: 'More information' }))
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
})

describe('SettingsAdvancedDisclosure and SettingsCardAlert', () => {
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
})

describe('SearchableSelectListbox', () => {
  it('user filters and navigates options with keyboard when choosing an item, then selection and Escape work cleanly', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn<(item: { id: string; label: string }) => void>()
    const items = [
      { id: 'alpha', label: 'Alpha Theme' },
      { id: 'beta', label: 'Beta Theme' },
      { id: 'gamma', label: 'Gamma Theme' }
    ]

    render(
      <SearchableSelectListbox
        emptyMessage="No themes found."
        getItemKey={(item) => item.id}
        getItemText={(item) => item.label}
        items={items}
        listboxLabel="Themes"
        onSelect={onSelect}
        searchLabel="Search themes"
        searchPlaceholder="Search themes"
        selectedKey="beta"
        trigger={
          <Button ink={false} type="button" variant="outline">
            Choose theme
          </Button>
        }
      />
    )

    const trigger = screen.getByRole('button', { name: 'Choose theme' })
    await user.click(trigger)

    const search = screen.getByRole('textbox', { name: 'Search themes' })
    await waitFor(() => expect(search).toHaveFocus())
    expect(screen.getByRole('option', { name: 'Beta Theme' })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    await user.keyboard('{ArrowDown}{End}{Home}{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith(items[1])
    expect(screen.queryByRole('listbox', { name: 'Themes' })).toBeNull()

    await user.click(trigger)
    const reopenedSearch = screen.getByRole('textbox', { name: 'Search themes' })
    await user.type(reopenedSearch, 'zzz')
    expect(screen.getByText('No themes found.')).toBeVisible()

    await user.clear(reopenedSearch)
    await user.keyboard('{ArrowDown}{Escape}')
    expect(screen.queryByRole('listbox', { name: 'Themes' })).toBeNull()
  })
})
