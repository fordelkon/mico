import '@testing-library/jest-dom/vitest'

import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '../../../components/primitives/context-menu'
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

describe('ContextMenu', () => {
  it('user opens the menu when right-clicking, then the item action runs', () => {
    function RenameAction() {
      const [renamed, setRenamed] = useState(false)

      return (
        <>
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <button type="button">Conversation</button>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem onSelect={() => setRenamed(true)}>Rename</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
          <output>{renamed ? 'Renamed' : 'Original title'}</output>
        </>
      )
    }

    render(<RenameAction />)

    const trigger = screen.getByRole('button', { name: 'Conversation' })
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    fireEvent(trigger, event)

    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeVisible()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    expect(screen.getByRole('status')).toHaveTextContent('Renamed')
  })

  it('user right-clicks a trigger when inside InkProvider, then context menu applies no-drag, propagates scope, and renders popover ink', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(180, 96))

    render(
      <InkProvider density="compact" motion="reduced">
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button type="button">Thread</button>
          </ContextMenuTrigger>
          <ContextMenuContent seed="ctx-seed">
            <ContextMenuItem>Pin</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </InkProvider>
    )

    fireEvent(
      screen.getByRole('button', { name: 'Thread' }),
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    )

    const menu = screen.getByRole('menu')
    expect(menu.className).toContain('[-webkit-app-region:no-drag]')
    expect(menu).toHaveAttribute('data-density', 'compact')
    expect(menu).toHaveAttribute('data-motion', 'reduced')
    expect(menu).toHaveAttribute('data-ink-ready', '')
    expect(menu.querySelector('svg[data-ink="popover"]')).not.toBeNull()
  })

  it('user right-clicks a trigger when ink is disabled, then context menu omits SVG ink', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(180, 96))

    render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button type="button">Thread</button>
        </ContextMenuTrigger>
        <ContextMenuContent ink={false}>
          <ContextMenuItem>Pin</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    )

    fireEvent(
      screen.getByRole('button', { name: 'Thread' }),
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    )

    const menu = screen.getByRole('menu')
    expect(menu).not.toHaveAttribute('data-ink-ready')
    expect(menu.querySelector('svg[data-ink]')).toBeNull()
  })
})
