import '@testing-library/jest-dom/vitest'

import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  fieldVariants
} from '@mico/ui/components/primitives/field'
import { InkProvider } from '@mico/ui/lib/ink/index'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

function mockLayoutBox(width: number, height: number) {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
    // SAFETY: jsdom reports 0x0 boxes; a synthetic DOMRect verifies wavy ink accent rendering on FieldError.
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

describe('Field', () => {
  it('user clicks a FieldLabel linked via htmlFor when filling a form, then the associated input receives focus', async () => {
    const user = userEvent.setup()

    render(
      <Field>
        <FieldLabel htmlFor="api-key">API Key</FieldLabel>
        <input id="api-key" type="text" />
        <FieldDescription>Stored locally in your encrypted keychain.</FieldDescription>
      </Field>
    )

    const group = screen.getByRole('group')
    expect(group).toHaveAttribute('data-slot', 'field')
    expect(group).toHaveAttribute('data-orientation', 'vertical')
    expect(screen.getByText('Stored locally in your encrypted keychain.')).toHaveAttribute(
      'data-slot',
      'field-description'
    )

    await user.click(screen.getByText('API Key'))
    expect(screen.getByLabelText('API Key')).toHaveFocus()
    expect(fieldVariants({ orientation: 'horizontal' })).toContain('flex-row')
  })

  it('user sees a single or multi-item FieldError alert when validation fails, then duplicate messages collapse and wavy ink renders', () => {
    mockLayoutBox(180, 6)

    const { rerender } = render(
      <InkProvider>
        <Field invalid orientation="horizontal">
          <FieldLabel htmlFor="base-url">Base URL</FieldLabel>
          <input id="base-url" aria-invalid="true" />
          <FieldError seed="err1">URL must start with https://</FieldError>
        </Field>
      </InkProvider>
    )

    const group = screen.getByRole('group')
    expect(group).toHaveAttribute('data-invalid', 'true')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('URL must start with https://')
    expect(alert.querySelector('svg[data-ink="underline"]')).not.toBeNull()

    rerender(
      <Field invalid>
        <FieldError
          ink={false}
          errors={[
            { message: 'Required field' },
            { message: 'Required field' },
            { message: 'Must be at least 8 characters' },
            undefined
          ]}
        />
      </Field>
    )

    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Required field')
    expect(items[1]).toHaveTextContent('Must be at least 8 characters')
  })

  it('user clears field errors when errors list is empty or whitespace, then FieldError renders nothing', () => {
    const { rerender } = render(<FieldError errors={[]} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    rerender(<FieldError errors={[{ message: '   ' }]} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    rerender(<FieldError errors={[{ message: 'Invalid token' }]} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid token')
  })
})
