import '@testing-library/jest-dom/vitest'

import {
  RadioCardItem,
  RadioGroup,
  RadioGroupItem
} from '@mico/ui/components/primitives/radio-group'
import { InkProvider } from '@mico/ui/lib/ink/index'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

function mockLayoutBox(width: number, height: number) {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
    // SAFETY: jsdom reports 0x0 boxes; a synthetic DOMRect exercises radio and card ink drawing.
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
    } as DOMRect
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('RadioGroup', () => {
  it('user selects a radio item when clicking or navigating with arrow keys, then selection updates exclusively', async () => {
    const user = userEvent.setup()
    const onValueChange = vi.fn<(value: string) => void>()

    render(
      <RadioGroup defaultValue="light" onValueChange={onValueChange} aria-label="Color mode">
        <RadioGroupItem value="light" aria-label="Light" />
        <RadioGroupItem value="dark" aria-label="Dark" />
        <RadioGroupItem value="system" aria-label="System" />
      </RadioGroup>
    )

    const light = screen.getByRole('radio', { name: 'Light' })
    const dark = screen.getByRole('radio', { name: 'Dark' })
    const system = screen.getByRole('radio', { name: 'System' })

    expect(light).toBeChecked()
    expect(dark).not.toBeChecked()

    await user.click(dark)
    expect(dark).toBeChecked()
    expect(dark).toHaveAttribute('data-touched', '')
    expect(light).not.toBeChecked()
    expect(onValueChange).toHaveBeenLastCalledWith('dark')

    await user.keyboard('{ArrowDown>}')
    await waitFor(() => expect(system).toHaveFocus())
    await user.keyboard('{/ArrowDown}')
    expect(system).toBeChecked()
    expect(onValueChange).toHaveBeenLastCalledWith('system')
  })

  it('user navigates theme cards with keyboard arrows when using RadioCardItem, then roving tabIndex and checked state move together', async () => {
    const user = userEvent.setup()
    mockLayoutBox(160, 88)

    render(
      <InkProvider>
        <RadioGroup defaultValue="parchment" aria-label="Theme preset">
          <RadioCardItem value="parchment" radius={14} seed="t1">
            <span>Parchment</span>
          </RadioCardItem>
          <RadioCardItem value="slate" seed="t2">
            <span>Slate</span>
          </RadioCardItem>
          <RadioCardItem value="forest" disabled seed="t3">
            <span>Forest</span>
          </RadioCardItem>
        </RadioGroup>
      </InkProvider>
    )

    const parchment = screen.getByRole('radio', { name: 'Parchment' })
    const slate = screen.getByRole('radio', { name: 'Slate' })
    const forest = screen.getByRole('radio', { name: 'Forest' })

    expect(parchment).toHaveAttribute('data-slot', 'radio-card-item')
    expect(parchment).toHaveAttribute('data-ink-ready', '')
    expect(parchment.querySelector('svg[data-ink="card"]')).not.toBeNull()
    expect(parchment).toBeChecked()
    expect(forest).toBeDisabled()

    await user.tab()
    expect(parchment).toHaveFocus()
    expect(parchment).toHaveAttribute('tabindex', '0')
    expect(slate).toHaveAttribute('tabindex', '-1')

    await user.keyboard('{ArrowDown>}')
    await waitFor(() => expect(slate).toHaveFocus())
    await user.keyboard('{/ArrowDown}')
    expect(slate).toHaveAttribute('tabindex', '0')
    expect(parchment).toHaveAttribute('tabindex', '-1')
    expect(slate).toBeChecked()
    expect(parchment).not.toBeChecked()
  })

  it('user renders an invalid disabled radio group when group attributes are set, then child items inherit disabled and invalid ink state', () => {
    mockLayoutBox(20, 20)

    render(
      <InkProvider>
        <RadioGroup aria-label="Approval mode" aria-invalid="true" disabled>
          <RadioGroupItem value="ask" aria-label="Ask every time" seed="r1" />
          <RadioCardItem value="auto" seed="r2">
            Auto
          </RadioCardItem>
        </RadioGroup>
      </InkProvider>
    )

    const radio = screen.getByRole('radio', { name: 'Ask every time' })
    const card = screen.getByRole('radio', { name: 'Auto' })
    expect(radio).toBeDisabled()
    expect(radio.querySelector('svg[data-ink="radio"]')).not.toBeNull()
    expect(card).toBeDisabled()
    expect(card).toHaveAttribute('aria-invalid', 'true')
  })
})
