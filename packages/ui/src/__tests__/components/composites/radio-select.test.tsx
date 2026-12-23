import '@testing-library/jest-dom/vitest'

import { InkProvider } from '@mico/ui/lib/ink'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RadioSelect } from '../../../components/composites/radio-select'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('RadioSelect', () => {
  it('user selects an option when clicking it, then the trigger shows the value', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn<(value: string) => void>()

    function CodeThemeSelect() {
      const [value, setValue] = React.useState('auto')
      return (
        <RadioSelect
          aria-label="Code theme"
          onValueChange={(nextValue) => {
            onValueChange(nextValue)
            setValue(nextValue)
          }}
          options={[
            { label: 'Auto', value: 'auto' },
            { label: 'GitHub Dark', value: 'github-dark' }
          ]}
          value={value}
        />
      )
    }

    render(<CodeThemeSelect />)

    await user.click(screen.getByRole('button', { name: 'Code theme' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'GitHub Dark' }))

    expect(onValueChange).toHaveBeenCalledOnce()
    expect(onValueChange).toHaveBeenCalledWith('github-dark')
    expect(screen.getByRole('button', { name: 'Code theme' })).toHaveTextContent('GitHub Dark')
  })

  it('user cannot open the select when it is disabled, then no menu renders', async () => {
    const user = userEvent.setup()

    render(
      <RadioSelect
        aria-label="Code theme"
        disabled
        onValueChange={vi.fn<(value: string) => void>()}
        options={[{ label: 'Auto', value: 'auto' }]}
        value="auto"
      />
    )

    const trigger = screen.getByRole('button', { name: 'Code theme' })
    expect(trigger).toBeDisabled()

    await user.click(trigger)

    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('user passes ink false and size sm when rendering RadioSelect, then the trigger omits ink and reflects size', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 120,
      bottom: 28,
      width: 120,
      height: 28,
      toJSON: () => ({})
    })

    render(
      <InkProvider>
        <RadioSelect
          aria-label="Density"
          ink={false}
          onValueChange={vi.fn<(value: string) => void>()}
          options={[{ label: 'Calm', value: 'calm' }]}
          size="sm"
          value="calm"
        />
      </InkProvider>
    )

    const trigger = screen.getByRole('button', { name: 'Density' })
    expect(trigger).toHaveAttribute('data-size', 'sm')
    expect(trigger).not.toHaveAttribute('data-ink-host')
    expect(trigger.querySelector('svg[data-ink]')).toBeNull()
  })
})
