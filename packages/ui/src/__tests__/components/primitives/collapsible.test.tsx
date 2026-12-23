import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@mico/ui/components/primitives/collapsible'
import { InkProvider } from '@mico/ui/lib/ink'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'

describe('Collapsible', () => {
  it('user toggles a collapsible section when clicking the trigger, then hidden content expands and collapses', async () => {
    const user = userEvent.setup()

    render(
      <Collapsible>
        <CollapsibleTrigger>Project sessions</CollapsibleTrigger>
        <CollapsibleContent>Session Alpha</CollapsibleContent>
      </Collapsible>
    )

    const trigger = screen.getByRole('button', { name: 'Project sessions' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Session Alpha')).not.toBeInTheDocument()

    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Session Alpha')).toBeVisible()

    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('user opens collapsible content with pencil or dashed marginRule when measured, then a decorative vertical ink rule renders', () => {
    mockLayoutBox(8, 96)

    const { rerender } = render(
      <InkProvider>
        <Collapsible defaultOpen>
          <CollapsibleTrigger>Group</CollapsibleTrigger>
          <CollapsibleContent marginRule seed="mr1">
            Nested thread
          </CollapsibleContent>
        </Collapsible>
      </InkProvider>
    )

    const content = screen.getByText('Nested thread').closest('[data-slot="collapsible-content"]')
    expect(content).toHaveAttribute('data-margin-rule', 'pencil')
    const rule = content?.querySelector('[data-slot="collapsible-margin-rule"]')
    expect(rule).toHaveAttribute('aria-hidden', 'true')
    expect(rule?.querySelector('svg[data-ink="rule"]')).not.toBeNull()

    rerender(
      <InkProvider>
        <Collapsible defaultOpen>
          <CollapsibleTrigger>Group</CollapsibleTrigger>
          <CollapsibleContent marginRule="dashed" seed="mr2">
            Nested thread
          </CollapsibleContent>
        </Collapsible>
      </InkProvider>
    )
    expect(content?.querySelector('[data-slot="collapsible-margin-rule"]')).toHaveAttribute(
      'data-margin-rule',
      'dashed'
    )
  })

  it('user renders an accent margin rule when marginRule is accent, then no ink SVG mounts and accent bar marks the notice', () => {
    mockLayoutBox(8, 96)

    render(
      <Collapsible defaultOpen>
        <CollapsibleTrigger>Notice</CollapsibleTrigger>
        <CollapsibleContent marginRule="accent">Settings notice details</CollapsibleContent>
      </Collapsible>
    )

    const content = screen
      .getByText('Settings notice details')
      .closest('[data-slot="collapsible-content"]')
    const rule = content?.querySelector('[data-slot="collapsible-margin-rule"]')
    expect(rule).toHaveAttribute('data-margin-rule', 'accent')
    expect(rule?.querySelector('svg[data-ink]')).toBeNull()
  })
})
