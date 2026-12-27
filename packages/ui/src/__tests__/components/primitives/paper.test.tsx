import { Paper } from '@mico/ui/components/primitives/paper'
import { InkProvider } from '@mico/ui/lib/ink'
import { render, screen } from '@testing-library/react'
import * as React from 'react'
import { describe, expect, it } from 'vitest'

describe('Paper', () => {
  it('user views a paper container when rendered with default props, then it renders paper stock with ink host attributes', () => {
    render(<Paper data-testid="sheet">Daily notes</Paper>)

    const sheet = screen.getByTestId('sheet')
    expect(sheet.tagName).toBe('DIV')
    expect(sheet).toHaveAttribute('data-slot', 'paper')
    expect(sheet).toHaveAttribute('data-stock', 'paper')
    expect(sheet).toHaveAttribute('data-ink-host', '')
    expect(sheet).toHaveTextContent('Daily notes')
    expect(sheet.querySelector('[data-slot="paper-rules"]')).toBeNull()
  })

  it('user selects a semantic landmark tag when passing the as prop, then the matching element renders with a forwarded ref', () => {
    const ref = React.createRef<HTMLElement>()
    render(
      <Paper as="section" ref={ref} aria-label="Workspace summary" stock="slip" shadow="hair">
        Summary
      </Paper>
    )

    const section = screen.getByRole('region', { name: 'Workspace summary' })
    expect(section.tagName).toBe('SECTION')
    expect(ref.current).toBe(section)
    expect(section).toHaveAttribute('data-stock', 'slip')
  })

  it('user enables ruled or dotted stationery when passing rules, then decorative ruling mounts without affecting screen readers', () => {
    const { rerender } = render(
      <Paper data-testid="ruled-sheet" rules="ruled" stock="pad">
        Line one
      </Paper>
    )

    const ruled = screen.getByTestId('ruled-sheet')
    const ruledLayer = ruled.querySelector('[data-slot="paper-rules"]')
    expect(ruled).toHaveAttribute('data-rules', 'ruled')
    expect(ruledLayer).toHaveAttribute('aria-hidden', 'true')

    rerender(
      <Paper data-testid="ruled-sheet" rules="dots" stock="note" shadow="none">
        Dot grid
      </Paper>
    )
    expect(ruled).toHaveAttribute('data-rules', 'dots')
    expect(ruled.querySelector('[data-slot="paper-rules"]')).toHaveAttribute('aria-hidden', 'true')
  })

  it('user renders paper with ink enabled and measured dimensions when inside InkProvider, then an SVG card frame mounts', () => {
    render(
      <InkProvider>
        <Paper
          data-testid="inked-paper"
          stock="card"
          radius={14}
          size={[240, 140]}
          seed="p1"
          elevated
          interactive
        >
          Inked sheet
        </Paper>
      </InkProvider>
    )

    const sheet = screen.getByTestId('inked-paper')
    expect(sheet).toHaveAttribute('data-ink-ready', '')
    expect(sheet.className).toContain('rounded-(--ll-sheet-radius)')
    expect(sheet.className).not.toContain('calm:rounded-xl')
    expect(sheet).toHaveStyle({ '--ll-sheet-radius': '14px' })
    expect(sheet.querySelector('svg[data-ink="card"]')).not.toBeNull()
  })

  it('user disables ink when passing ink false, then no SVG frame or ink host attribute renders', () => {
    render(
      <Paper data-testid="plain-paper" ink={false} size={[240, 140]}>
        Plain fallback
      </Paper>
    )

    const sheet = screen.getByTestId('plain-paper')
    expect(sheet).not.toHaveAttribute('data-ink-host')
    expect(sheet).not.toHaveAttribute('data-ink-ready')
    expect(sheet.querySelector('svg[data-ink]')).toBeNull()
  })
})
