import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'
import { Kbd } from '../../../components/primitives/kbd'

describe('Kbd', () => {
  it('user views a measured shortcut keycap when a seed is provided, then keycap ink SVG renders deterministically', () => {
    mockLayoutBox(32, 20)

    render(
      <>
        <Kbd seed="cmd-k">⌘K</Kbd>
        <Kbd seed="cmd-k">⌘K</Kbd>
      </>
    )

    const [first, second] = screen.getAllByText('⌘K')
    const firstSvg = first.querySelector('svg[data-ink="keycap"]')
    const secondSvg = second.querySelector('svg[data-ink="keycap"]')

    expect(first).toHaveAttribute('data-ink-ready', '')
    expect(firstSvg).not.toBeNull()
    expect(firstSvg?.innerHTML).toBe(secondSvg?.innerHTML)
  })

  it('user views a shortcut keycap when ink is disabled, then no SVG ink layer mounts', () => {
    mockLayoutBox(32, 20)

    render(<Kbd ink={false}>Esc</Kbd>)

    const kbd = screen.getByText('Esc')
    expect(kbd).not.toHaveAttribute('data-ink-ready')
    expect(kbd.querySelector('svg[data-ink]')).toBeNull()
  })
})
