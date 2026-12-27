import { InkProvider } from '@mico/ui/lib/ink'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'
import { RadioSelect } from '../../../components/composites/radio-select'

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
    mockLayoutBox(120, 28)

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

  it('user labels a RadioSelect when passing an id prop, then it forwards to the trigger button for label association', () => {
    render(
      <>
        <label htmlFor="code-font-select">Code font</label>
        <RadioSelect
          aria-label="Code font"
          id="code-font-select"
          onValueChange={vi.fn<(value: string) => void>()}
          options={[{ label: 'JetBrains Mono', value: 'jetbrains' }]}
          value="jetbrains"
        />
      </>
    )

    expect(screen.getByRole('button', { name: 'Code font' })).toHaveAttribute(
      'id',
      'code-font-select'
    )
  })
})
