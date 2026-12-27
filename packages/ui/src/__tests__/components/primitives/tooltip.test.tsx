import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'
import {
  onOverlayCloseAutoFocus,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '../../../components/primitives/tooltip'
import { InkProvider } from '../../../lib/ink'

afterEach(() => {
  vi.restoreAllMocks()
})

function renderTooltip(open: boolean) {
  render(
    <TooltipProvider>
      <Tooltip open={open}>
        <TooltipTrigger asChild>
          <button type="button">Details</button>
        </TooltipTrigger>
        <TooltipContent>More information</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

describe('Tooltip', () => {
  it('user sees the tooltip content when it is open, then it renders accessibly', () => {
    renderTooltip(true)

    expect(screen.getByRole('button', { name: 'Details' })).toBeInTheDocument()
    expect(screen.getByRole('tooltip')).toHaveTextContent('More information')
  })

  it('user sees no tooltip content when it is closed, then nothing is rendered', () => {
    renderTooltip(false)

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('user opens a tooltip when inside InkProvider, then scope propagates and tooltip ink mounts', () => {
    mockLayoutBox(140, 28)

    render(
      <InkProvider density="compact" motion="reduced">
        <TooltipProvider>
          <Tooltip open>
            <TooltipTrigger asChild>
              <button type="button">Details</button>
            </TooltipTrigger>
            <TooltipContent seed="tip-seed">More information</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </InkProvider>
    )

    const content = document.querySelector('[data-slot="tooltip-content"]')
    expect(content).not.toBeNull()
    expect(content).toHaveAttribute('data-density', 'compact')
    expect(content).toHaveAttribute('data-motion', 'reduced')
    expect(content).toHaveAttribute('data-ink-ready', '')
    expect(content?.className).toContain('data-ink-ready:shadow-ll-slip')
    expect(content?.className).not.toContain('data-ink-ready:shadow-none')
    expect(content?.querySelector('svg[data-ink="tooltip"]')).not.toBeNull()
    const arrow = content?.querySelector('svg:not([data-ink])')
    expect(arrow?.getAttribute('class')).toContain('group-data-ink-ready/tooltip:hidden')
  })

  it('user opens a tooltip when ink is disabled, then no SVG ink layer mounts', () => {
    mockLayoutBox(140, 28)

    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger asChild>
            <button type="button">Details</button>
          </TooltipTrigger>
          <TooltipContent ink={false}>Plain tooltip</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )

    const content = document.querySelector('[data-slot="tooltip-content"]')
    expect(content).not.toHaveAttribute('data-ink-ready')
    expect(content?.querySelector('svg[data-ink="tooltip"]')).toBeNull()
  })

  it('user focuses a tooltip trigger when focus is not focus-visible, then the tooltip stays closed', () => {
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">Details</button>
          </TooltipTrigger>
          <TooltipContent>More information</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )

    const button = screen.getByRole('button', { name: 'Details' })
    // jsdom aliases :focus-visible to :focus, so stub matches at the DOM seam to simulate pointer focus.
    const matchesSpy = vi.spyOn(button, 'matches').mockImplementation((selector) => {
      if (selector === ':focus') return true
      if (selector === ':focus-visible') return false
      return false
    })

    act(() => {
      button.focus()
    })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    act(() => {
      button.blur()
    })
    matchesSpy.mockRestore()

    act(() => {
      button.focus()
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('More information')
  })

  it('user closes an overlay when focus returns to a tooltip trigger, then the tooltip stays closed', async () => {
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">Details</button>
          </TooltipTrigger>
          <TooltipContent>More information</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )

    const button = screen.getByRole('button', { name: 'Details' })
    const onClose = vi.fn<(event: Event) => void>()
    const handleCloseAutoFocus = onOverlayCloseAutoFocus(onClose)
    button.addEventListener('overlay-close', handleCloseAutoFocus, { once: true })

    act(() => {
      button.dispatchEvent(new Event('overlay-close'))
      button.focus()
    })
    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    // After the microtask clears restoration state, a fresh keyboard focus opens the tooltip again.
    await Promise.resolve()
    act(() => {
      button.blur()
      button.focus()
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('More information')
  })
})
