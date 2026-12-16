import '@testing-library/jest-dom/vitest'

import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle
} from '@mico/ui/components/primitives/card'
import { InkProvider } from '@mico/ui/lib/ink/index'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

function mockLayoutBox(width: number, height: number) {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
    // SAFETY: jsdom does not run layout; returning a synthetic DOMRect simulates a measured host element.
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
    } as DOMRect
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Card', () => {
  it('user views a composed card when all slots are provided, then header, action, content, and footer render cleanly', () => {
    render(
      <Card data-testid="card">
        <CardHeader>
          <CardTitle>Appearance</CardTitle>
          <CardDescription>Choose theme and paper texture</CardDescription>
          <CardAction>
            <button type="button">Reset</button>
          </CardAction>
        </CardHeader>
        <CardContent>Theme options</CardContent>
        <CardFooter>Saved automatically</CardFooter>
      </Card>
    )

    const card = screen.getByTestId('card')
    expect(card).toHaveAttribute('data-slot', 'card')
    expect(card).toHaveAttribute('data-stock', 'card')
    expect(screen.getByText('Appearance')).toHaveAttribute('data-slot', 'card-title')
    expect(screen.getByText('Choose theme and paper texture')).toHaveAttribute(
      'data-slot',
      'card-description'
    )
    expect(screen.getByRole('button', { name: 'Reset' })).toBeVisible()
    expect(screen.getByText('Theme options')).toHaveAttribute('data-slot', 'card-content')
    expect(screen.getByText('Saved automatically')).toHaveAttribute('data-slot', 'card-footer')
  })

  it('user enables bordered rules on card sections when layout is measured, then hand-drawn pencil rules render on header and footer', () => {
    mockLayoutBox(320, 80)

    render(
      <InkProvider>
        <Card data-testid="card">
          <CardHeader data-testid="header" bordered rule="dashed" seed="hdr">
            <CardTitle className="font-serif">Session Notes</CardTitle>
          </CardHeader>
          <CardContent>Body</CardContent>
          <CardFooter data-testid="footer" className="border-t" rule="wavy" seed="ftr">
            Footer
          </CardFooter>
        </Card>
      </InkProvider>
    )

    const header = screen.getByTestId('header')
    const footer = screen.getByTestId('footer')
    expect(header).toHaveAttribute('data-bordered', '')
    expect(header).toHaveAttribute('data-ink-ready', '')
    expect(header.querySelector('svg[data-ink="rule"]')).not.toBeNull()
    expect(footer).toHaveAttribute('data-bordered', '')
    expect(footer).toHaveAttribute('data-ink-ready', '')
    expect(footer.querySelector('svg[data-ink="rule"]')).not.toBeNull()
  })

  it('user omits bordered rules or disables ink when rendering header and footer, then no divider SVG mounts', () => {
    mockLayoutBox(320, 80)

    render(
      <Card ink={false}>
        <CardHeader data-testid="plain-header">
          <CardTitle>Plain</CardTitle>
        </CardHeader>
        <CardFooter data-testid="no-ink-footer" bordered ink={false}>
          No ink rule
        </CardFooter>
      </Card>
    )

    expect(screen.getByTestId('plain-header').querySelector('svg[data-ink]')).toBeNull()
    expect(screen.getByTestId('no-ink-footer')).toHaveAttribute('data-bordered', '')
    expect(screen.getByTestId('no-ink-footer').querySelector('svg[data-ink]')).toBeNull()
  })
})
