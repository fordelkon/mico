import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'
import { Popover, PopoverContent, PopoverTrigger } from '../../../index'
import { InkProvider } from '../../../lib/ink'

describe('Popover', () => {
  it('user sees the popover content when it is open, then it renders in the portal', () => {
    render(
      <Popover open>
        <PopoverTrigger>Model options</PopoverTrigger>
        <PopoverContent>Choose a model</PopoverContent>
      </Popover>
    )

    expect(screen.getByRole('button', { name: 'Model options' })).toBeInTheDocument()
    expect(screen.getByText('Choose a model')).toBeVisible()
  })

  it('user sees no popover content when it is closed, then nothing renders', () => {
    render(
      <Popover open={false}>
        <PopoverTrigger>Model options</PopoverTrigger>
        <PopoverContent>Choose a model</PopoverContent>
      </Popover>
    )

    expect(screen.queryByText('Choose a model')).not.toBeInTheDocument()
  })

  it('user opens a popover when inside InkProvider, then no-drag, scope attributes, and popover ink mount', () => {
    mockLayoutBox(240, 120)

    render(
      <InkProvider density="compact" motion="reduced">
        <Popover open>
          <PopoverTrigger>Model options</PopoverTrigger>
          <PopoverContent seed="model-pop">Choose a model</PopoverContent>
        </Popover>
      </InkProvider>
    )

    const content = screen.getByText('Choose a model').closest('[data-slot="popover-content"]')

    expect(content).not.toBeNull()
    expect(content?.className).toContain('[-webkit-app-region:no-drag]')
    expect(content).toHaveAttribute('data-density', 'compact')
    expect(content).toHaveAttribute('data-motion', 'reduced')
    expect(content).toHaveAttribute('data-ink-ready', '')
    expect(content?.querySelector('svg[data-ink="popover"]')).not.toBeNull()
  })

  it('user opens a popover when ink is disabled, then no SVG ink layer mounts', () => {
    mockLayoutBox(240, 120)

    render(
      <Popover open>
        <PopoverTrigger>Model options</PopoverTrigger>
        <PopoverContent ink={false}>Plain popover</PopoverContent>
      </Popover>
    )

    const content = screen.getByText('Plain popover').closest('[data-slot="popover-content"]')

    expect(content).not.toHaveAttribute('data-ink-ready')
    expect(content?.querySelector('svg[data-ink]')).toBeNull()
  })
})
