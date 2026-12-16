import '@testing-library/jest-dom/vitest'

import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IconTooltipButton } from '../../../components/composites/icon-tooltip-button'
import { TooltipProvider } from '../../../components/primitives/tooltip'

afterEach(() => {
  vi.useRealTimers()
})

describe('IconTooltipButton', () => {
  it('user clicks the icon button when adding an item, then the action runs', async () => {
    const user = userEvent.setup()
    function AddAction() {
      const [added, setAdded] = useState(false)

      return (
        <>
          <IconTooltipButton
            className="custom-class"
            icon={<span>+</span>}
            label="Add item"
            onClick={() => setAdded(true)}
          />
          <output>{added ? 'Added' : 'Empty'}</output>
        </>
      )
    }

    render(<AddAction />)

    const button = screen.getByRole('button', { name: 'Add item' })
    await user.click(button)

    expect(button).toHaveClass('custom-class')
    expect(screen.getByText('+')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('Added')
  })

  it('user focuses the icon button when it has a label, then the tooltip shows', () => {
    render(<IconTooltipButton icon={<svg />} label="Add item" />)
    fireEvent.focus(screen.getByRole('button', { name: 'Add item' }))

    expect(screen.getByRole('tooltip')).toHaveTextContent('Add item')
  })

  it('user focuses the button when custom content is set, then that tooltip shows', () => {
    render(
      <IconTooltipButton
        icon={<svg />}
        label="Add item"
        tooltip={<span>Creates a new item</span>}
      />
    )

    fireEvent.focus(screen.getByRole('button', { name: 'Add item' }))
    expect(screen.getByRole('tooltip')).toHaveTextContent('Creates a new item')
  })

  it('user clicks the icon button when it is disabled, then it stays disabled', () => {
    render(<IconTooltipButton disabled icon={<svg />} label="Add item" size="icon-lg" />)

    const button = screen.getByRole('button', { name: 'Add item' })
    expect(button).toBeDisabled()
  })

  it('user focuses the button when a tooltip side is set, then the tooltip opens there', () => {
    render(
      <IconTooltipButton
        icon={<svg />}
        label="Add item"
        tooltipAlign="start"
        tooltipSide="bottom"
      />
    )
    fireEvent.focus(screen.getByRole('button', { name: 'Add item' }))

    expect(screen.getByRole('tooltip')).toHaveAttribute('data-side', 'bottom')
    expect(screen.getByRole('tooltip')).toHaveAttribute('data-align', 'start')
  })

  it('user focuses the button when its tooltip is suppressed, then no tooltip shows', () => {
    const { rerender } = render(<IconTooltipButton icon={<svg />} label="Add item" />)
    fireEvent.focus(screen.getByRole('button', { name: 'Add item' }))
    expect(screen.getByRole('tooltip')).toHaveTextContent('Add item')

    rerender(<IconTooltipButton icon={<svg />} label="Add item" tooltipDisabled />)
    fireEvent.focus(screen.getByRole('button', { name: 'Add item' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('user hovers icon buttons when inside a tooltip provider, then they share its delay and warmup', () => {
    vi.useFakeTimers()

    render(
      <TooltipProvider delayDuration={350} skipDelayDuration={300}>
        <IconTooltipButton icon={<svg />} label="Copy" />
        <IconTooltipButton icon={<svg />} label="Share" />
      </TooltipProvider>
    )

    const copyButton = screen.getByRole('button', { name: 'Copy' })
    const shareButton = screen.getByRole('button', { name: 'Share' })

    fireEvent.pointerMove(copyButton, { pointerType: 'mouse' })
    act(() => {
      vi.advanceTimersByTime(349)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('Copy')

    fireEvent.pointerLeave(copyButton, { clientX: 0, clientY: 0 })
    fireEvent.pointerMove(document, { clientX: 500, clientY: 500 })
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.pointerMove(shareButton, { pointerType: 'mouse' })
    expect(screen.getByRole('tooltip')).toHaveTextContent('Share')
  })

  it('user hovers an icon button when tooltipDelayDuration is set, then it uses that delay', () => {
    vi.useFakeTimers()

    render(
      <TooltipProvider delayDuration={350}>
        <IconTooltipButton icon={<svg />} label="Pin" tooltipDelayDuration={120} />
      </TooltipProvider>
    )

    fireEvent.pointerMove(screen.getByRole('button', { name: 'Pin' }), { pointerType: 'mouse' })
    act(() => {
      vi.advanceTimersByTime(119)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('Pin')
  })
})
