import '@testing-library/jest-dom/vitest'

import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '../../../components/primitives/dropdown-menu'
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

function renderOpenMenu(children: React.ReactNode) {
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
      <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>
  )
}

describe('DropdownMenu', () => {
  it('user selects a menu item when clicking it, then its label updates', async () => {
    const user = userEvent.setup()
    function RenameAction() {
      const [renamed, setRenamed] = useState(false)

      return (
        <>
          <DropdownMenu open>
            <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => setRenamed(true)}>
                {renamed ? 'Renamed' : 'Rename'}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )
    }

    render(<RenameAction />)

    expect(screen.getByRole('menu')).toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }))

    expect(screen.getByRole('menuitem', { name: 'Renamed' })).toBeVisible()
  })

  it('user cannot select the item when it is disabled, then no selection occurs', async () => {
    const user = userEvent.setup()
    function DeleteAction() {
      const [deleted, setDeleted] = useState(false)

      return (
        <>
          <DropdownMenu open>
            <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem disabled onSelect={() => setDeleted(true)}>
                {deleted ? 'Deleted' : 'Delete'}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )
    }

    render(<DeleteAction />)
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))

    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeVisible()
  })

  it('user sees the submenu when it is open, then it renders as a second menu', () => {
    renderOpenMenu(
      <DropdownMenuSub open>
        <DropdownMenuSubTrigger>Share</DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuItem>Email</DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    )

    expect(screen.getAllByRole('menu')).toHaveLength(2)
    expect(screen.getByRole('menuitem', { name: 'Email' })).toBeInTheDocument()
  })

  it('user opens a dropdown menu and submenu when inside InkProvider, then both apply no-drag, select-none, scope, and popover ink', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(180, 100))

    render(
      <InkProvider density="compact" motion="reduced">
        <DropdownMenu open>
          <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
          <DropdownMenuContent seed="menu-main">
            <DropdownMenuSub open>
              <DropdownMenuSubTrigger>Share</DropdownMenuSubTrigger>
              <DropdownMenuSubContent seed="menu-sub">
                <DropdownMenuItem>Email</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
      </InkProvider>
    )

    const menus = screen.getAllByRole('menu')
    expect(menus).toHaveLength(2)
    for (const menu of menus) {
      expect(menu.className).toContain('[-webkit-app-region:no-drag]')
      expect(menu.className).toContain('select-none')
      expect(menu).toHaveAttribute('data-density', 'compact')
      expect(menu).toHaveAttribute('data-motion', 'reduced')
      expect(menu).toHaveAttribute('data-ink-ready', '')
      expect(menu.querySelector('svg[data-ink="popover"]')).not.toBeNull()
    }
  })

  it('user opens a dropdown menu when ink is disabled, then no SVG ink layer mounts', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(180, 100))

    render(
      <DropdownMenu open>
        <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
        <DropdownMenuContent ink={false}>
          <DropdownMenuItem>Rename</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )

    const menu = screen.getByRole('menu')
    expect(menu).not.toHaveAttribute('data-ink-ready')
    expect(menu.querySelector('svg[data-ink]')).toBeNull()
  })
})
