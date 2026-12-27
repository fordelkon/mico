import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'
import { Kbd } from '../../../components/primitives/kbd'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '../../../components/primitives/tooltip'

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

  it('user views Kbd keycaps when rendered inside ink and non-ink TooltipContent, then tooltip group contrast classes match cleanly', () => {
    mockLayoutBox(120, 28)

    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger asChild>
            <button type="button">Ink tip</button>
          </TooltipTrigger>
          <TooltipContent seed="ink-tip">
            Send <Kbd seed="ink-kbd">⌘↵</Kbd> <Kbd ink={false}>Shift</Kbd>
          </TooltipContent>
        </Tooltip>
        <Tooltip open>
          <TooltipTrigger asChild>
            <button type="button">Plain tip</button>
          </TooltipTrigger>
          <TooltipContent ink={false}>
            Cancel <Kbd seed="plain-tip-kbd">Esc</Kbd> <Kbd ink={false}>Q</Kbd>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )

    const inkKbd = document.querySelector(
      '[data-slot="tooltip-content"][data-ink-ready] kbd[data-ink-ready]'
    )
    const nonInkKbdInInkTip = document.querySelector(
      '[data-slot="tooltip-content"][data-ink-ready] kbd:not([data-ink-ready])'
    )
    const inkKbdInPlainTip = document.querySelector(
      '[data-slot="tooltip-content"]:not([data-ink-ready]) kbd[data-ink-ready]'
    )
    const nonInkKbdInPlainTip = document.querySelector(
      '[data-slot="tooltip-content"]:not([data-ink-ready]) kbd:not([data-ink-ready])'
    )

    expect(inkKbd).not.toBeNull()
    expect(nonInkKbdInInkTip).not.toBeNull()
    expect(inkKbdInPlainTip).not.toBeNull()
    expect(nonInkKbdInPlainTip).not.toBeNull()

    for (const kbd of [inkKbd, nonInkKbdInInkTip, inkKbdInPlainTip, nonInkKbdInPlainTip]) {
      expect(kbd?.className).toContain('group-data-ink-ready/tooltip:text-foreground')
      expect(kbd?.className).toContain('group-data-ink-ready/tooltip:bg-surface-primary/70')
      expect(kbd?.className).toContain('group-data-ink-ready/tooltip:border-border-subtle')
      expect(kbd?.className).not.toContain('in-data-[slot=tooltip-content]:in-data-ink-ready:')
    }
    expect(inkKbd?.className).toContain(
      'data-ink-ready:group-data-ink-ready/tooltip:bg-transparent'
    )
    expect(inkKbd?.className).toContain(
      'data-ink-ready:group-data-ink-ready/tooltip:border-transparent'
    )
  })
})
