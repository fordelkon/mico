import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'
import { Button } from '../../../components/primitives/button'

describe('Button', () => {
  it('user clicks the button when it is enabled, then the action runs', async () => {
    const user = userEvent.setup()
    function SaveAction() {
      const [saved, setSaved] = useState(false)

      return (
        <>
          <Button onClick={() => setSaved(true)}>Save</Button>
          <output>{saved ? 'Saved' : 'Unsaved'}</output>
        </>
      )
    }

    render(<SaveAction />)
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByRole('status')).toHaveTextContent('Saved')
  })

  it('user clicks the button when it is disabled, then the action does not run', async () => {
    const user = userEvent.setup()
    function SaveAction() {
      const [saved, setSaved] = useState(false)

      return (
        <>
          <Button disabled onClick={() => setSaved(true)}>
            Save
          </Button>
          <output>{saved ? 'Saved' : 'Unsaved'}</output>
        </>
      )
    }

    render(<SaveAction />)
    const button = screen.getByRole('button', { name: 'Save' })
    await user.click(button)

    expect(button).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved')
  })

  it('user opens the settings link when the button renders a child anchor, then it presents as a link', () => {
    render(
      <Button asChild>
        <a href="/settings">Settings</a>
      </Button>
    )

    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('user views a measured button when a deterministic seed is provided, then it renders ink SVG with matching output across mounts', () => {
    mockLayoutBox(120, 32)

    render(
      <>
        <Button seed="primary-save">Save A</Button>
        <Button seed="primary-save">Save B</Button>
      </>
    )

    const buttonA = screen.getByRole('button', { name: 'Save A' })
    const buttonB = screen.getByRole('button', { name: 'Save B' })
    const svgA = buttonA.querySelector('svg[data-ink="button"]')
    const svgB = buttonB.querySelector('svg[data-ink="button"]')

    expect(buttonA).toHaveAttribute('data-ink-host', '')
    expect(buttonA).toHaveAttribute('data-ink-ready', '')
    expect(svgA).not.toBeNull()
    expect(svgA?.innerHTML).toBe(svgB?.innerHTML)
  })

  it('user views a button when ink is disabled, then no SVG ink layer or host attributes mount', () => {
    mockLayoutBox(120, 32)

    render(<Button ink={false}>Plain</Button>)

    const button = screen.getByRole('button', { name: 'Plain' })

    expect(button).not.toHaveAttribute('data-ink-host')
    expect(button).not.toHaveAttribute('data-ink-ready')
    expect(button.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user views an asChild link button when measured with ink enabled, then the ink SVG mounts inside the link', () => {
    mockLayoutBox(120, 32)

    render(
      <Button asChild seed="link-btn">
        <a href="/docs">Docs</a>
      </Button>
    )

    const link = screen.getByRole('link', { name: 'Docs' })

    expect(link).toHaveAttribute('data-ink-ready', '')
    expect(link.querySelector('svg[data-ink="button"]')).not.toBeNull()
  })
})
