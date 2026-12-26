import { fireEvent, render, screen } from '@testing-library/react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useGlidingHighlight } from '../../hooks/use-gliding-highlight'

function ListHarness(): React.JSX.Element {
  const { containerProps, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()

  return (
    <div data-testid="list" {...containerProps}>
      <span data-testid="pill" {...highlightProps} />
      <button {...getItemProps('first')} type="button">
        First
      </button>
      <button {...getItemProps('second')} type="button">
        Second
      </button>
    </div>
  )
}

afterEach(() => {
  delete document.documentElement.dataset.motion
  vi.restoreAllMocks()
})

describe('useGlidingHighlight', () => {
  it('user focuses and hovers items when navigating a list, then the highlight snaps on entry and glides across pointer moves', () => {
    // Stub layout offset metrics so jsdom exposes non-zero item coordinates.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32)
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.textContent === 'Second' ? 36 : 4
    })

    render(<ListHarness />)

    const pill = screen.getByTestId('pill')
    const first = screen.getByRole('button', { name: 'First' })
    const second = screen.getByRole('button', { name: 'Second' })

    expect(pill).toHaveStyle({ opacity: '0' })

    fireEvent.pointerEnter(first, { pointerType: 'mouse' })
    expect(pill).toHaveStyle({ height: '32px', opacity: '1', transform: 'translateY(4px)' })
    expect(pill).toHaveAttribute('data-instant', 'true')

    fireEvent.pointerEnter(second, { pointerType: 'mouse' })
    expect(pill).toHaveStyle({ height: '32px', opacity: '1', transform: 'translateY(36px)' })
    expect(pill).not.toHaveAttribute('data-instant')

    fireEvent.focus(first)
    expect(pill).toHaveStyle({ transform: 'translateY(4px)' })
    expect(pill).toHaveAttribute('data-instant', 'true')
  })

  it('user leaves the container when a highlight is active, then the highlight hides cleanly', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32)
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockReturnValue(4)

    render(<ListHarness />)

    const pill = screen.getByTestId('pill')
    const list = screen.getByTestId('list')
    const first = screen.getByRole('button', { name: 'First' })

    fireEvent.pointerEnter(first, { pointerType: 'mouse' })
    expect(pill).toHaveStyle({ opacity: '1' })

    fireEvent.mouseLeave(list)
    expect(pill).toHaveStyle({ opacity: '0' })
    expect(pill).toHaveAttribute('data-instant', 'true')
  })

  it('user enables reduced motion when navigating a list, then the highlight moves without transitions', () => {
    document.documentElement.dataset.motion = 'reduced'
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32)
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.textContent === 'Second' ? 36 : 4
    })

    render(<ListHarness />)

    const pill = screen.getByTestId('pill')
    fireEvent.pointerEnter(screen.getByRole('button', { name: 'First' }), { pointerType: 'mouse' })
    fireEvent.pointerEnter(screen.getByRole('button', { name: 'Second' }), { pointerType: 'mouse' })

    expect(pill).toHaveStyle({ opacity: '1', transition: 'none' })
    expect(pill).toHaveAttribute('data-instant', 'true')
  })
})
