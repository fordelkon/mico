import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Markdown } from './markdown'

afterEach(() => {
  vi.restoreAllMocks()
})

function queryCodeBlock(): Element | null {
  return document.querySelector('[data-slot="code-block"]')
}

describe('Markdown', () => {
  it('user reads the streamed answer with a caret when text streams, then no per-word wrappers bloat it', () => {
    const { container: answer } = render(<Markdown isStreaming text="The answer is arriving." />)

    expect(answer).toHaveTextContent('The answer is arriving.')
    // SAFETY: per-word animation wrappers only exist as streamdown markers, but retaining one wrapper
    // per streamed word can exhaust renderer memory, so their absence is guarded at this seam.
    expect(answer.querySelectorAll('[data-sd-animate]')).toHaveLength(0)
    // SAFETY: jsdom runs no CSS animations, so the inline caret variable is the only handle for the visible caret.
    expect(answer.querySelector('[style*="--streamdown-caret"]')).toHaveStyle({
      '--streamdown-caret': '" ●"'
    })
  })

  it('user sees unlabelled fenced blocks as numbered cards when rendering, then blank lines survive', () => {
    render(<Markdown isStreaming={false} text={'```\nconst answer = 42\n\n```'} />)

    const codeBlock = queryCodeBlock()

    expect(codeBlock).toHaveTextContent('const answer = 42')
    expect(codeBlock).not.toHaveTextContent('text')
    expect(codeBlock).toHaveTextContent('1')
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeVisible()
    // The preserved blank line renders as a second numbered line in the gutter.
    expect(screen.getByText('2')).toBeVisible()
  })

  it('user sees an unfinished fenced block marked streaming when open, then the source renders', () => {
    render(<Markdown isStreaming text={'```ts\nconst draft ='} />)

    const codeBlock = queryCodeBlock()

    expect(codeBlock).toHaveAttribute('data-state', 'streaming')
    expect(screen.getByRole('log')).toHaveTextContent('const draft =')
  })

  it('user sees inline code stay plain when backticks are used, then no card wraps it', () => {
    render(<Markdown isStreaming={false} text={'Use `const answer = 42` inline.'} />)

    expect(queryCodeBlock()).toBeNull()
    expect(screen.getByText('const answer = 42').closest('code')).toBeInTheDocument()
  })

  it('user reads two referenced snippets when the last fence is open, then only that snippet is writing', () => {
    const text = [
      'See [guide][doc].',
      '[doc]: https://example.org',
      '~~~~js\nconst done = 1\n~~~~',
      '```js\nconst live ='
    ].join('\n\n')
    const { rerender } = render(<Markdown isStreaming text={text} />)
    expect(screen.getAllByTestId('code-block').map((block) => block.dataset.state)).toEqual([
      'complete',
      'streaming'
    ])
    rerender(<Markdown isStreaming text={text + ' 2\n```'} />)
    expect(screen.getAllByTestId('code-block').map((block) => block.dataset.state)).toEqual([
      'complete',
      'complete'
    ])
    expect(screen.queryByText('Writing')).not.toBeInTheDocument()
    expect(screen.queryByText('Ready')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'guide' })).toHaveAttribute(
      'href',
      'https://example.org/'
    )
  })

  it('user reads a closed fence when more prose streams, then its copy control keeps focus through completion', () => {
    const code = '```ts\nconst first = 1\n'
    const { rerender } = render(<Markdown isStreaming text={code} />)
    const copy = screen.getByRole('button', { name: 'Copy code' })
    expect(screen.getByText('Writing')).toBeVisible()
    copy.focus()
    const final = code + '```\n\nThe first value is ready.'
    rerender(<Markdown isStreaming text={final} />)
    expect(queryCodeBlock()).toHaveAttribute('data-state', 'complete')
    expect(screen.queryByText('Writing')).not.toBeInTheDocument()
    expect(screen.queryByText('Ready')).not.toBeInTheDocument()
    rerender(<Markdown isStreaming={false} text={final} />)
    expect(copy).toHaveFocus()
    expect(screen.getByText('The first value is ready.')).toBeVisible()
  })

  it('user reads a fenced snippet with bracket colons when prose streams after it, then earlier blocks stay settled', () => {
    const code = '```ts\ntype Map = {\n  [key: string]: number\n}\n```'
    const { rerender } = render(<Markdown isStreaming text={`${code}\n\nFirst`} />)
    const copy = screen.getByRole('button', { name: 'Copy code' })
    copy.focus()
    rerender(<Markdown isStreaming text={`${code}\n\nFirst paragraph continues.`} />)
    expect(queryCodeBlock()).toHaveAttribute('data-state', 'complete')
    expect(copy).toHaveFocus()
    expect(screen.getByText('First paragraph continues.')).toBeVisible()
  })

  it('user toggles line wrapping on a code block when inspecting long lines, then the wrap control updates', () => {
    render(<Markdown isStreaming={false} text={'```ts\nconst veryLongLine = 1\n```'} />)

    const wrapButton = screen.getByRole('button', { name: 'Wrap lines' })
    expect(wrapButton).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(wrapButton)
    expect(screen.getByRole('button', { name: 'Disable line wrap' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })

  it('user sees math delimiters stay literal when they appear inside code, then no math renders', () => {
    render(<Markdown isStreaming={false} text={'`$x^2$`\n\n```tex\n$$x$$\n```'} />)

    expect(document.querySelector('.katex')).toBeNull()
    expect(screen.getByText('$x^2$').closest('code')).toBeInTheDocument()
    expect(queryCodeBlock()).toHaveTextContent('$$x$$')
  })

  it('user sees block math render when the formula closes, then the expression appears', async () => {
    const { container } = render(<Markdown isStreaming={false} text="$$E = mc^2$$" />)

    await waitFor(() => {
      expect(container.querySelector('.katex')).toBeInTheDocument()
    })
  })

  it('user sees an unclosed block formula as source when streaming, then it stays literal', () => {
    const { container } = render(<Markdown isStreaming text="$$E = mc^2" />)

    expect(container.querySelector('.katex')).toBeNull()
    expect(container).toHaveTextContent('$$E = mc^2')
  })

  it('user sees currency stay literal when single-dollar math is qualified, then only real math renders', async () => {
    const { container } = render(
      <Markdown isStreaming={false} text="$x^2$ costs $5 and uses $HOME" />
    )

    await waitFor(() => {
      expect(container.querySelectorAll('.katex')).toHaveLength(1)
    })
    expect(container).toHaveTextContent('$5')
    expect(container).toHaveTextContent('$HOME')
  })

  it('user sees raw source for unsupported languages when streaming, then the content stays readable', () => {
    render(<Markdown isStreaming text={'```unknown-language\nplain content\n```'} />)

    expect(queryCodeBlock()).toHaveTextContent('plain content')
  })

  it('user clicks footnote references across sibling replies when notes share numbers, then each reply jumps only to its own footnote', () => {
    const markdownWithNotes = 'Claim[^1] and repeat[^1].\n\n[^1]: Scoped note.'
    const { container } = render(
      <>
        <Markdown isStreaming={false} text={markdownWithNotes} />
        <Markdown isStreaming={false} text={markdownWithNotes} />
      </>
    )

    const wrappers = Array.from(container.querySelectorAll('.mico-markdown'))
    expect(wrappers).toHaveLength(2)

    const firstRef = wrappers[0].querySelector<HTMLAnchorElement>('a[data-footnote-ref]')
    const secondRef = wrappers[1].querySelector<HTMLAnchorElement>('a[data-footnote-ref]')
    if (!firstRef || !secondRef) throw new Error('Expected footnote references in both replies.')

    expect(firstRef.id).not.toBe(secondRef.id)
    expect(firstRef.hash).not.toBe(secondRef.hash)

    const firstTarget = document.getElementById(firstRef.hash.slice(1))
    expect(firstTarget).not.toBeNull()
    expect(wrappers[0].contains(firstTarget)).toBe(true)

    fireEvent.click(firstRef)
    expect(firstTarget).toHaveFocus()

    const auxClick = new MouseEvent('auxclick', { bubbles: true, cancelable: true })
    firstRef.dispatchEvent(auxClick)
    expect(auxClick.defaultPrevented).toBe(true)
  })

  it('user sees streaming state transition when a reply settles, then the root attribute updates', () => {
    const { container, rerender } = render(<Markdown isStreaming text="Drafting reply." />)

    expect(container.querySelector('.mico-markdown')).toHaveAttribute('data-streaming', 'true')

    rerender(<Markdown isStreaming={false} text="Final reply." />)
    expect(container.querySelector('.mico-markdown')).toHaveAttribute('data-streaming', 'false')
  })

  it('user keeps code block focus when bracket-caret syntax streams later, then plugins stay stable', () => {
    const code = '```ts\nconst stable = 1\n```'
    const { rerender } = render(<Markdown isStreaming text={`${code}\n\nMatch`} />)
    const copy = screen.getByRole('button', { name: 'Copy code' })
    copy.focus()

    rerender(<Markdown isStreaming text={`${code}\n\nMatch \`[^0-9\\s]\` in prose.`} />)

    expect(copy).toHaveFocus()
    expect(queryCodeBlock()).toHaveAttribute('data-state', 'complete')
  })

  it('user reads streaming display math with underscores when unclosed, then italics do not corrupt it before KaTeX renders', async () => {
    const { container, rerender } = render(
      <Markdown isStreaming text={'Intro\n\n$$a_1 + b_2 * c_3'} />
    )

    expect(container.querySelector('.katex')).toBeNull()
    expect(container.querySelector('em')).toBeNull()
    expect(container.querySelector('.mico-math-draft')).toHaveTextContent('$$a_1 + b_2 * c_3')

    rerender(<Markdown isStreaming={false} text={'Intro\n\n$$a_1 + b_2 * c_3$$'} />)

    expect(container.querySelector('.mico-math-draft')).toBeNull()
    await waitFor(() => {
      expect(container.querySelector('.katex')).toBeInTheDocument()
    })
  })

  it('user watches a streamed code block complete when the closing fence arrives, then tokens persist seamlessly', async () => {
    const initial = '```ts\nconst answer = 42\n'
    const { rerender } = render(<Markdown isStreaming text={initial} />)

    const hasHighlightedTokens = (): boolean =>
      Array.from(
        screen.getByTestId('code-block').querySelectorAll<HTMLElement>('[data-code-token]')
      ).some((token) => token.textContent === 'const')

    await expect.poll(hasHighlightedTokens).toBe(true)

    rerender(<Markdown isStreaming={false} text={`${initial}const next = 43\n\`\`\``} />)

    expect(hasHighlightedTokens()).toBe(true)
    expect(queryCodeBlock()).toHaveAttribute('data-state', 'complete')
    expect(queryCodeBlock()).toHaveTextContent('const next = 43')
  })

  it('user opens a markdown table fullscreen when exploring data, then actions focus and the dialog toggles cleanly', async () => {
    const user = userEvent.setup()
    const tableMarkdown = [
      '| Metric | Value |',
      '| --- | --- |',
      '| Latency | 42ms |',
      '| Throughput | 1200/s |'
    ].join('\n')

    const { container } = render(<Markdown isStreaming={false} text={tableMarkdown} />)

    const wrapper = container.querySelector('[data-streamdown="table-wrapper"]')
    expect(wrapper).toBeInTheDocument()
    expect(wrapper?.querySelector('[data-streamdown="table-header"]')).toHaveTextContent('Metric')

    const copyButton = screen.getByRole('button', { name: 'Copy table' })
    copyButton.focus()
    expect(copyButton).toHaveFocus()

    const fullscreenButton = screen.getByRole('button', { name: 'View fullscreen' })
    await user.click(fullscreenButton)

    const dialog = screen.getByRole('dialog', { name: 'View fullscreen' })
    expect(dialog).toHaveAttribute('data-streamdown', 'table-fullscreen')
    expect(dialog.querySelector('[data-streamdown="table"]')).toHaveTextContent('Latency')

    await user.click(screen.getByRole('button', { name: 'Exit fullscreen' }))
    expect(screen.queryByRole('dialog', { name: 'View fullscreen' })).not.toBeInTheDocument()
  })

  it('user copies a code block when clipboard access fails, then failure is announced and retrying succeeds', async () => {
    const user = userEvent.setup()
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValueOnce(new Error('Clipboard unavailable'))
      .mockResolvedValueOnce()

    render(<Markdown isStreaming={false} text={'```ts\nconst answer = 42\n```'} />)

    const copyButton = screen.getByRole('button', { name: 'Copy code' })
    await user.click(copyButton)

    expect(await screen.findByRole('status')).toHaveTextContent('Could not copy code')
    expect(screen.getByRole('button', { name: 'Could not copy code' })).toHaveTextContent('Failed')

    await user.click(screen.getByRole('button', { name: 'Could not copy code' }))

    expect(await screen.findByRole('status')).toHaveTextContent('Copied')
    expect(screen.getByRole('button', { name: 'Copied' })).toHaveTextContent('Copied')
    expect(writeText).toHaveBeenCalledTimes(2)
    expect(writeText).toHaveBeenLastCalledWith('const answer = 42')
  })

  it('user reads numbered code lines when scrolling wide lines, then the gutter stays anchored with crisp contrast', () => {
    render(
      <Markdown
        isStreaming={false}
        text={'```ts\nconst lineOne = true\nconst lineTwo = false\n```'}
      />
    )

    const lineOneGutter = screen.getByText('1')
    expect(lineOneGutter).toHaveClass('sticky', 'left-0', 'bg-code-body', 'text-text-tertiary')
    expect(lineOneGutter).not.toHaveClass('text-text-tertiary/65')
  })

  it('user reads GFM checklists and strikethrough prose when rendered, then semantic controls appear', () => {
    const { container } = render(
      <Markdown isStreaming={false} text={'- [x] Done ~~old~~\n- [ ] Pending\n'} />
    )

    const checkboxes = container.querySelectorAll<HTMLInputElement>(
      'li.task-list-item input[type="checkbox"]'
    )
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0]).toBeChecked()
    expect(checkboxes[1]).not.toBeChecked()
    expect(container.querySelector('del')).toHaveTextContent('old')
  })
})
