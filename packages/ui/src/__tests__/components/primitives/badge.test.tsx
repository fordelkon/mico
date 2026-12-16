import '@testing-library/jest-dom/vitest'

import { Badge, badgeVariants } from '@mico/ui/components/primitives/badge'
import { InkProvider } from '@mico/ui/lib/ink/index'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

function mockLayoutBox(width: number, height: number) {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
    // SAFETY: jsdom does not compute layout boxes; a synthetic DOMRect exercises measured ink SVG rendering.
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

describe('Badge', () => {
  it('user reads semantic status badges when variants are rendered, then each carries its variant attribute and contrast class', () => {
    render(
      <div>
        <Badge>Default</Badge>
        <Badge variant="secondary">Secondary</Badge>
        <Badge variant="destructive">Error</Badge>
        <Badge variant="outline">Outline</Badge>
        <Badge variant="ghost">Ghost</Badge>
        <Badge variant="success" size="sm">
          Connected
        </Badge>
        <Badge variant="warning" size="lg">
          Rate limited
        </Badge>
      </div>
    )

    expect(screen.getByText('Default')).toHaveAttribute('data-variant', 'default')
    expect(screen.getByText('Error')).toHaveClass('text-destructive-foreground')
    expect(screen.getByText('Connected')).toHaveAttribute('data-variant', 'success')
    expect(screen.getByText('Connected')).toHaveAttribute('data-size', 'sm')
    expect(screen.getByText('Rate limited')).toHaveAttribute('data-variant', 'warning')
    expect(screen.getByText('Rate limited')).toHaveAttribute('data-size', 'lg')
    expect(badgeVariants({ variant: 'destructive' })).toContain('text-destructive-foreground')
  })

  it('user views a numeric count badge when count exceeds max, then the badge caps display with a plus sign', () => {
    const { rerender } = render(<Badge count={7} />)
    expect(screen.getByText('7')).toBeVisible()

    rerender(<Badge count={120} max={99} />)
    expect(screen.getByText('99+')).toBeVisible()
  })

  it('user views a tally badge when ink is active and count is within range, then tally strokes draw with screen-reader text', () => {
    mockLayoutBox(48, 24)

    render(
      <InkProvider>
        <Badge data-testid="tally" count={5} tally seed="t1" />
      </InkProvider>
    )

    const badge = screen.getByTestId('tally')
    expect(badge).toHaveAttribute('data-ink-ready', '')
    expect(badge.querySelector('svg[data-ink="chip"]')).not.toBeNull()
    expect(badge.querySelector('[data-slot="badge-tally"]')).not.toBeNull()
    expect(screen.getByText('5')).toHaveClass('sr-only')
  })

  it('user disables ink on a tally badge when ink is false, then the numeric label renders visibly instead of blank strokes', () => {
    render(<Badge data-testid="plain-tally" count={5} tally ink={false} />)

    const badge = screen.getByTestId('plain-tally')
    expect(badge).toHaveTextContent('5')
    expect(badge.querySelector('[data-slot="badge-tally"]')).toBeNull()
    expect(badge.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user clicks a badge rendered as a child link when asChild is true, then it presents as an anchor and preserves ink slot', async () => {
    mockLayoutBox(96, 24)
    const user = userEvent.setup()
    const onClick = vi.fn<() => void>()

    render(
      <InkProvider>
        <Badge asChild variant="outline" tone="sky" onClick={onClick}>
          <a href="#mcp">MCP Tools</a>
        </Badge>
      </InkProvider>
    )

    const link = screen.getByRole('link', { name: 'MCP Tools' })
    expect(link).toHaveAttribute('data-slot', 'badge')
    expect(link.querySelector('svg[data-ink="chip"]')).not.toBeNull()
    await user.click(link)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
