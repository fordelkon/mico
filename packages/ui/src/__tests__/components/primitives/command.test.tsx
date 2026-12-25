import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'
import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '../../../components/primitives/command'

describe('Command', () => {
  it('user sees the command input when the dialog opens, then its content renders', () => {
    render(
      <CommandDialog open>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandItem value="dark">Dark theme</CommandItem>
        </CommandList>
      </CommandDialog>
    )

    expect(screen.getByPlaceholderText('Search commands')).toBeInTheDocument()
  })

  it('user sees only matches when typing a query, then other items are filtered out', async () => {
    const user = userEvent.setup()

    render(
      <Command>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandGroup heading="Appearance">
            <CommandItem value="light theme">Light theme</CommandItem>
            <CommandItem value="dark theme">Dark theme</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    )

    await user.type(screen.getByPlaceholderText('Search commands'), 'dark')

    expect(screen.getByRole('option', { name: 'Dark theme' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Light theme' })).not.toBeInTheDocument()
  })

  it('user presses Enter when a command is highlighted, then it is selected', async () => {
    const user = userEvent.setup()

    function ThemeCommand() {
      const [selection, setSelection] = useState('')

      return (
        <>
          <Command>
            <CommandInput placeholder="Search commands" />
            <CommandList>
              <CommandItem value="dark" onSelect={setSelection}>
                Dark theme
              </CommandItem>
            </CommandList>
          </Command>
          <output>{selection}</output>
        </>
      )
    }

    render(<ThemeCommand />)

    await user.click(screen.getByPlaceholderText('Search commands'))
    await user.keyboard('{Enter}')

    expect(screen.getByText('dark')).toBeInTheDocument()
  })

  it('user opens the command dialog when ink is opted in, then it applies no-drag and renders dialog ink', () => {
    mockLayoutBox(420, 280)

    render(
      <CommandDialog open ink seed="cmd-palette">
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandItem value="dark">Dark theme</CommandItem>
        </CommandList>
      </CommandDialog>
    )

    const dialog = screen.getByRole('dialog', { name: 'Command Palette' })
    const inputGroup = screen
      .getByPlaceholderText('Search commands')
      .closest('[data-slot="input-group"]')
    expect(dialog.className).toContain('[app-region:no-drag]')
    expect(dialog.className).toContain('[-webkit-app-region:no-drag]')
    expect(dialog.className).toContain('animate-none')
    expect(dialog).toHaveAttribute('data-ink-ready', '')
    expect(dialog.querySelector('svg[data-ink="dialog"]')).not.toBeNull()
    expect(inputGroup).not.toHaveAttribute('data-ink-host')
    expect(inputGroup?.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user opens the command dialog with defaults when pressing Cmd+K, then dialog ink and motion are omitted for instant response', () => {
    mockLayoutBox(420, 280)

    render(
      <CommandDialog open>
        <CommandInput placeholder="Search commands" />
      </CommandDialog>
    )

    const dialog = screen.getByRole('dialog', { name: 'Command Palette' })
    expect(dialog.className).toContain('animate-none')
    expect(dialog).not.toHaveAttribute('data-ink-ready')
    expect(dialog.querySelector('svg[data-ink="dialog"]')).toBeNull()
  })
})
