import '@testing-library/jest-dom/vitest'

import { Stamp } from '@mico/ui/components/primitives/stamp'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

afterEach(() => {
  document.querySelectorAll('[data-ll-defs="injected"]').forEach((el) => el.remove())
})

describe('Stamp', () => {
  it('user views a rubber stamp when text is provided, then an accessible SVG stamp mounts using font-stamp and injected defs', () => {
    render(<Stamp text="APPROVAL REQUIRED" tone="red" contour="rect" seed="s1" />)

    const stamp = screen.getByRole('img', { name: 'APPROVAL REQUIRED' })
    expect(stamp.tagName.toLowerCase()).toBe('svg')
    expect(stamp).toHaveAttribute('data-slot', 'stamp')
    expect(stamp).toHaveAttribute('data-ink', 'stamp')
    expect(stamp).toHaveAttribute('data-contour', 'rect')
    expect(stamp).toHaveAttribute('data-tone', 'red')
    expect(stamp).toHaveClass('font-stamp')
    expect(stamp.innerHTML).toContain('APPROVAL REQUIRED')
    expect(document.querySelectorAll('svg[data-ll-defs="injected"]')).toHaveLength(1)
  })

  it('user renders circle, pill, sub-label, dashed, ghost, and preset sizes when configured, then dimensions and markup reflect options', () => {
    const { rerender } = render(
      <Stamp
        text="READY"
        sub="V2"
        contour="circle"
        tone="blue"
        dashed
        ghost
        stars={2}
        tilt={-4}
        size={72}
        seed="s2"
      />
    )

    const circleStamp = screen.getByRole('img', { name: 'READY — V2' })
    expect(circleStamp).toHaveAttribute('data-contour', 'circle')
    expect(circleStamp).toHaveAttribute('data-tone', 'blue')
    expect(circleStamp.innerHTML).toContain('V2')
    expect(circleStamp.innerHTML).toContain('var(--ll-ink-you)')

    rerender(
      <Stamp text="COMPACTED" contour="pill" tone="green" size="sm" label="History compacted" />
    )
    const pillStamp = screen.getByRole('img', { name: 'History compacted' })
    expect(pillStamp).toHaveAttribute('data-contour', 'pill')
    expect(Number(pillStamp.getAttribute('width'))).toBeGreaterThan(0)
  })

  it('user passes blank stamp text when rendering Stamp, then nothing renders', () => {
    const { container } = render(<Stamp text="   " />)
    expect(container.firstChild).toBeNull()
  })
})
