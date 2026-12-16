import '@testing-library/jest-dom/vitest'

import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '../../../components/primitives/tooltip'
import { InkProvider } from '../../../lib/ink'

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
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(140, 28))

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
    expect(content?.querySelector('svg[data-ink="tooltip"]')).not.toBeNull()
  })

  it('user opens a tooltip when ink is disabled, then no SVG ink layer mounts', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(140, 28))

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
})
