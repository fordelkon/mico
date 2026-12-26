import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { SegmentedControl } from '../../../components/composites/segmented-control'

describe('SegmentedControl', () => {
  it('user selects another segment when changing an option, then active state updates without re-emitting the current value', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn<(next: 'short' | 'long' | 'none') => void>()

    function Harness(): React.JSX.Element {
      const [mode, setMode] = React.useState<'short' | 'long' | 'none'>('short')
      return (
        <SegmentedControl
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

    render(<Harness />)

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

  it('user clicks a disabled segment when the option or group is disabled, then the selection does not change', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn<(next: 'a' | 'b') => void>()

    const { rerender } = render(
      <SegmentedControl
        aria-label="Mode"
        onValueChange={onValueChange}
        options={[
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta', disabled: true }
        ]}
        value="a"
      />
    )

    expect(screen.getByRole('button', { name: 'Beta' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Beta' }))
    expect(onValueChange).not.toHaveBeenCalled()

    rerender(
      <SegmentedControl
        aria-label="Mode"
        disabled
        onValueChange={onValueChange}
        options={[
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta' }
        ]}
        value="a"
      />
    )

    expect(screen.getByRole('button', { name: 'Alpha' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Beta' })).toBeDisabled()
  })

  it('user switches segments when buttons have measured dimensions, then the gliding thumb repositions and animates', async () => {
    const user = userEvent.setup()
    // Stub offset geometry so jsdom layout measurement produces non-zero thumb bounds.
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(64)
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(28)
    const leftSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetLeft', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.textContent === 'Second' ? 68 : 2
      })
    const topSpy = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockReturnValue(2)

    try {
      function Harness(): React.JSX.Element {
        const [value, setValue] = React.useState<'first' | 'second'>('first')
        return (
          <SegmentedControl
            aria-label="View"
            onValueChange={setValue}
            options={[
              { value: 'first', label: 'First' },
              { value: 'second', label: 'Second' }
            ]}
            value={value}
          />
        )
      }

      const { container } = render(<Harness />)
      const initialThumb = container.querySelector('[data-slot="segmented-control-thumb"]')
      expect(initialThumb).toHaveAttribute('data-animate', 'false')
      expect(initialThumb).toHaveStyle({ transform: 'translate3d(2px, 2px, 0)' })

      await user.click(screen.getByRole('button', { name: 'Second' }))
      const movedThumb = container.querySelector('[data-slot="segmented-control-thumb"]')
      expect(movedThumb).toHaveAttribute('data-animate', 'true')
      expect(movedThumb).toHaveStyle({ transform: 'translate3d(68px, 2px, 0)' })
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
      leftSpy.mockRestore()
      topSpy.mockRestore()
    }
  })
})
