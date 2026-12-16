import '@testing-library/jest-dom/vitest'

import { Bookmark, BookmarkRibbon } from '@mico/ui/components/primitives/bookmark'
import { InkProvider } from '@mico/ui/lib/ink/index'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

describe('Bookmark', () => {
  it('user clicks a bookmark toggle when pinning a workspace, then aria-pressed toggles and onPressedChange fires', async () => {
    const user = userEvent.setup()
    const onPressedChange = vi.fn<(pressed: boolean) => void>()

    render(
      <Bookmark tone="red" onPressedChange={onPressedChange}>
        Pin workspace
      </Bookmark>
    )

    const toggle = screen.getByRole('button', { name: 'Pin workspace' })
    expect(toggle).toHaveAttribute('data-slot', 'bookmark')
    expect(toggle).toHaveAttribute('data-tone', 'red')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(toggle).toHaveAttribute('data-state', 'on')
    expect(onPressedChange).toHaveBeenLastCalledWith(true)

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(onPressedChange).toHaveBeenLastCalledWith(false)
  })

  it('user omits children on a Bookmark when using default accessibility label, then it exposes Bookmark as its accessible name', () => {
    render(<Bookmark size="sm" tone="blue" />)

    const toggle = screen.getByRole('button', { name: 'Bookmark' })
    expect(toggle).toHaveAttribute('data-tone', 'blue')
  })

  it('user interacts with a disabled bookmark when clicking it, then pressed state remains unchanged', async () => {
    const user = userEvent.setup()
    const onPressedChange = vi.fn<(pressed: boolean) => void>()

    render(<Bookmark disabled aria-label="Archived workspace" onPressedChange={onPressedChange} />)

    const toggle = screen.getByRole('button', { name: 'Archived workspace' })
    await user.click(toggle)
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(onPressedChange).not.toHaveBeenCalled()
  })

  it('user renders measured Bookmark and static BookmarkRibbon when inside InkProvider, then ribbon SVG layers hydrate cleanly', () => {
    render(
      <InkProvider>
        <Bookmark
          aria-label="Favorite folder"
          tone="green"
          size={[32, 48]}
          defaultPressed
          seed="bm1"
        />
        <BookmarkRibbon data-testid="ribbon" tone="hi" size={[28, 52]} seed="bm2" />
      </InkProvider>
    )

    const toggle = screen.getByRole('button', { name: 'Favorite folder' })
    expect(toggle).toHaveAttribute('data-ink-ready', '')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(toggle.querySelector('svg[data-ink="bookmark"]')).not.toBeNull()

    const ribbon = screen.getByTestId('ribbon')
    expect(ribbon).toHaveAttribute('data-slot', 'bookmark-ribbon')
    expect(ribbon).toHaveAttribute('aria-hidden', 'true')
    expect(ribbon).toHaveAttribute('data-ink-ready', '')
    expect(ribbon.querySelector('svg[data-ink="bookmark"]')).not.toBeNull()
  })

  it('user disables ink on BookmarkRibbon when ink is false, then the CSS fallback ribbon stays visible without SVG', () => {
    render(<BookmarkRibbon data-testid="plain-ribbon" tone="marker" size="lg" ink={false} />)

    const ribbon = screen.getByTestId('plain-ribbon')
    expect(ribbon).not.toHaveAttribute('data-ink-host')
    expect(ribbon.querySelector('svg[data-ink]')).toBeNull()
    expect(ribbon.querySelector('[data-slot="bookmark-fallback"]')).not.toBeNull()
  })
})
