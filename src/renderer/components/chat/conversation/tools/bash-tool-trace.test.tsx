import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BashToolTrace } from './bash-tool-trace'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Terminal output following', () => {
  it('user expands terminal output when it contains formatting and OSC controls, then sees clean text', () => {
    render(
      <BashToolTrace
        output={
          '\u001b[31merror\u001b(B\u001b[0m\nplain text\n' +
          '\u001b]8;;https://secret.example\u0007visible link\u001b]8;;\u001b\\\nfinished'
        }
        stderr={'\u001b[33mwarning\u001b[0m'}
        isTruncated={false}
      />
    )

    const viewport = screen.getByRole('log', { name: 'Terminal output' })
    expect(viewport).toHaveTextContent('errorplain text')
    expect(viewport).toHaveTextContent('visible link')
    expect(viewport).toHaveTextContent('finished')
    expect(viewport).toHaveTextContent('warning')
    expect(viewport).not.toHaveTextContent('secret.example')
    expect(viewport).not.toHaveTextContent('\u001b')
    expect(viewport).not.toHaveTextContent('(B')
  })

  it('user opens output when an OSC sequence never terminates, then earlier readable text remains responsive', () => {
    render(
      <BashToolTrace
        output={`readable output\n${'\u001b]8;;'.repeat(20_000)}`}
        isTruncated={false}
      />
    )

    const viewport = screen.getByRole('log', { name: 'Terminal output' })
    expect(viewport).toHaveTextContent('readable output')
    expect(viewport).not.toHaveTextContent('8;;')
  })

  it('user reads earlier output when more text arrives, then their position is preserved until returning to the bottom', () => {
    const { rerender } = render(
      <BashToolTrace isStreaming output="First output" isTruncated={false} />
    )
    const viewport = screen.getByRole('log', { name: 'Terminal output' })
    // jsdom has no layout; provide viewport geometry at the browser boundary.
    let height = 500
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, get: () => height }
    })
    rerender(<BashToolTrace isStreaming output="Second output" isTruncated={false} />)
    expect(viewport.scrollTop).toBe(400)
    viewport.scrollTop = 100
    fireEvent.scroll(viewport)
    height = 600
    rerender(<BashToolTrace isStreaming output="Third output" isTruncated={false} />)
    expect(viewport.scrollTop).toBe(100)
    viewport.scrollTop = 500
    fireEvent.scroll(viewport)
    height = 700
    rerender(<BashToolTrace output="Final output" isTruncated={false} />)
    expect(viewport.scrollTop).toBe(600)
  })

  it('user copies a command and inspects stderr when reviewing a shell trace, then the command copies and stderr stays distinct', async () => {
    const user = userEvent.setup()
    // SAFETY: jsdom exposes no real clipboard; the spy is the seam for asserting what the user copies.
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    render(
      <BashToolTrace
        command="pnpm test"
        output="ok"
        stderr="deprecation warning"
        isTruncated={false}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Copy command' }))
    expect(writeText).toHaveBeenCalledWith('pnpm test')
    expect(screen.getByRole('button', { name: 'Copied command' })).toBeVisible()
    expect(document.querySelector('[data-stream="stderr"]')).toHaveTextContent(
      'deprecation warning'
    )
  })

  it('user toggles terminal height when reading shell output, then the viewport expands and collapses', async () => {
    const user = userEvent.setup()
    render(<BashToolTrace command="pnpm test" output="line 1\nline 2" isTruncated={false} />)

    const viewport = screen.getByRole('log', { name: 'Terminal output' })
    expect(viewport).not.toHaveAttribute('data-expanded')

    await user.click(screen.getByRole('button', { name: 'Expand terminal height' }))
    expect(viewport).toHaveAttribute('data-expanded', 'true')

    await user.click(screen.getByRole('button', { name: 'Collapse terminal height' }))
    expect(viewport).not.toHaveAttribute('data-expanded')
  })
})
