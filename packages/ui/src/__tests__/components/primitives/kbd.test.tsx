import '@testing-library/jest-dom/vitest'

import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Kbd } from '../../../components/primitives/kbd'

function createRect(width: number, height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({})
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Kbd', () => {
  it('user reads the shortcut when it has a tooltip, then the shortcut text and tooltip are shown', () => {
    render(<Kbd title="New chat shortcut">⌘ N</Kbd>)

    expect(screen.getByText('⌘ N')).toBeVisible()
    expect(screen.getByText('⌘ N')).toHaveAttribute('title', 'New chat shortcut')
  })

  it('user views a measured shortcut keycap when a seed is provided, then keycap ink SVG renders deterministically', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(32, 20))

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
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(32, 20))

    render(<Kbd ink={false}>Esc</Kbd>)

    const kbd = screen.getByText('Esc')
    expect(kbd).not.toHaveAttribute('data-ink-ready')
    expect(kbd.querySelector('svg[data-ink]')).toBeNull()
  })
})
