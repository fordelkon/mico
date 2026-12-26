import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { NumberInput } from '../../../components/composites/number-input'

afterEach(() => {
  vi.useRealTimers()
})

describe('NumberInput', () => {
  it('user clicks steppers and presses arrow keys when adjusting a value, then values clamp and commit', async () => {
    const user = userEvent.setup()
    const committed: Array<number | null> = []

    function Harness(): React.JSX.Element {
      const [timeoutSec, setTimeoutSec] = React.useState<number | null>(30)
      return (
        <NumberInput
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
    expect(input).toHaveAttribute('aria-valuetext', '30 sec')
    await user.click(inc)
    expect(input).toHaveValue('35')
    expect(committed.at(-1)).toBe(35)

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
      <NumberInput
        aria-label="Timeout"
        max={600}
        min={5}
        onCommit={onCommit}
        step={5}
        unit="sec"
        value={30}
      />
    )

    const input = screen.getByRole('spinbutton', { name: 'Timeout' })
    const inc = screen.getByRole('button', { name: 'Increase Timeout' })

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
    fireEvent.click(inc)

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(45)
  })

  it('user enters invalid text and blurs when editing a number, then invalid state shows and reverts safely', async () => {
    const user = userEvent.setup()
    const onCommit = vi.fn<(next: number | null) => void>()

    render(
      <NumberInput
        aria-label="Timeout"
        max={600}
        min={5}
        onCommit={onCommit}
        step={5}
        unit="sec"
        value={30}
      />
    )

    const input = screen.getByRole('spinbutton', { name: 'Timeout' })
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

  function renderNullableBudget(initialValue: number | null) {
    const committed: Array<number | null> = []

    function NullableHarness(): React.JSX.Element {
      const [budget, setBudget] = React.useState(initialValue)
      return (
        <NumberInput
          aria-label="Budget cap"
          clearLabel="Reset budget cap to Auto"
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

    return { committed, input: screen.getByRole('spinbutton', { name: 'Budget cap' }) }
  }

  it('user steps and clears a nullable number when starting empty, then value commits and resets to null', async () => {
    const user = userEvent.setup()
    const { committed, input } = renderNullableBudget(null)
    const inc = screen.getByRole('button', { name: 'Increase Budget cap' })
    const dec = screen.getByRole('button', { name: 'Decrease Budget cap' })

    expect(input).toHaveValue('')
    expect(dec).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Reset budget cap to Auto' })).toBeNull()

    await user.click(inc)
    expect(input).toHaveValue('48000')
    expect(committed).toEqual([48_000])
    expect(dec).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Reset budget cap to Auto' }))
    expect(input).toHaveValue('')
    expect(committed).toEqual([48_000, null])
  })

  it('user tabs to the reset button when a budget is set, then Enter clears it exactly once', async () => {
    const user = userEvent.setup()
    const { committed, input } = renderNullableBudget(48_000)
    expect(input).toHaveValue('48000')

    await user.tab()
    expect(screen.getByRole('button', { name: 'Reset budget cap to Auto' })).toHaveFocus()
    expect(committed).toEqual([])

    await user.keyboard('{Enter}')
    expect(committed).toEqual([null])
    expect(input).toHaveValue('')
    expect(input).not.toHaveAttribute('aria-valuenow')
    expect(screen.queryByRole('button', { name: 'Reset budget cap to Auto' })).toBeNull()
  })

  it('user presses Escape when editing a draft number, then uncommitted input reverts', async () => {
    const user = userEvent.setup()
    const onCommit = vi.fn<(next: number | null) => void>()

    render(
      <NumberInput aria-label="Retries" max={10} min={1} onCommit={onCommit} step={1} value={3} />
    )

    const input = screen.getByRole('spinbutton', { name: 'Retries' })
    await user.clear(input)
    await user.type(input, '9')
    expect(input).toHaveValue('9')

    await user.keyboard('{Escape}')
    expect(input).toHaveValue('3')
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('user clicks rapidly while an async commit is in flight when incrementing, then updates stay ordered', async () => {
    const user = userEvent.setup()
    const firstSave = Promise.withResolvers<boolean>()
    const secondSave = Promise.withResolvers<boolean>()
    const savedCalls: Array<number | null> = []

    function AsyncHarness(): React.JSX.Element {
      const [val, setVal] = React.useState<number | null>(30)
      return (
        <NumberInput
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
    expect(input).toHaveValue('40')

    secondSave.resolve(true)
    await Promise.resolve()
    expect(input).toHaveValue('40')
  })
})
