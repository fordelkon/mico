import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { SearchableSelectListbox } from '../../../components/composites/searchable-select-listbox'
import { Button } from '../../../components/primitives/button'

describe('SearchableSelectListbox', () => {
  it('user filters and navigates options with keyboard when choosing an item, then selection and Escape close cleanly', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn<(item: { id: string; label: string }) => void>()
    const items = [
      { id: 'alpha', label: 'Alpha Theme' },
      { id: 'beta', label: 'Beta Theme' },
      { id: 'gamma', label: 'Gamma Theme' }
    ]

    render(
      <SearchableSelectListbox
        emptyMessage="No themes found."
        getItemKey={(item) => item.id}
        getItemText={(item) => item.label}
        items={items}
        listboxLabel="Themes"
        onSelect={onSelect}
        searchLabel="Search themes"
        searchPlaceholder="Search themes"
        selectedKey="beta"
        trigger={
          <Button ink={false} type="button" variant="outline">
            Choose theme
          </Button>
        }
      />
    )

    const trigger = screen.getByRole('button', { name: 'Choose theme' })
    await user.click(trigger)

    const search = screen.getByRole('textbox', { name: 'Search themes' })
    await waitFor(() => expect(search).toHaveFocus())
    expect(screen.getByRole('option', { name: 'Beta Theme' })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    await user.keyboard('{ArrowDown}{End}{Home}{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith(items[1])
    expect(screen.queryByRole('listbox', { name: 'Themes' })).toBeNull()

    await user.click(trigger)
    const reopenedSearch = screen.getByRole('textbox', { name: 'Search themes' })
    await user.type(reopenedSearch, 'zzz')
    expect(screen.getByText('No themes found.')).toBeVisible()

    await user.clear(reopenedSearch)
    await user.keyboard('{ArrowDown}{Escape}')
    expect(screen.queryByRole('listbox', { name: 'Themes' })).toBeNull()
  })

  it('user searches with a custom filter and disabled item when narrowing options, then disabled rows stay unselectable', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn<(item: { code: string; id: string; locked?: boolean }) => void>()
    const items = [
      { code: 'us-east', id: 'east' },
      { code: 'eu-west', id: 'west', locked: true }
    ]

    render(
      <SearchableSelectListbox
        emptyMessage="No regions found."
        filterItem={(item, query) => item.code.includes(query)}
        getItemKey={(item) => item.id}
        getItemText={(item) => item.id}
        isItemDisabled={(item) => Boolean(item.locked)}
        items={items}
        listboxLabel="Regions"
        onSelect={onSelect}
        renderItem={(item) => <span>{item.code}</span>}
        searchLabel="Search regions"
        searchPlaceholder="Search regions"
        trigger={
          <Button ink={false} type="button" variant="outline">
            Choose region
          </Button>
        }
      />
    )

    await user.click(screen.getByRole('button', { name: 'Choose region' }))
    const lockedOption = screen.getByRole('option', { name: 'eu-west' })
    expect(lockedOption).toBeDisabled()

    await user.type(screen.getByRole('textbox', { name: 'Search regions' }), 'us')
    expect(screen.queryByRole('option', { name: 'eu-west' })).toBeNull()
    await user.click(screen.getByRole('option', { name: 'us-east' }))
    expect(onSelect).toHaveBeenCalledWith(items[0])
  })
})
