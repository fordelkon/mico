import { Alert, AlertDescription, AlertTitle } from '@mico/ui/components/primitives/alert'
import { InkProvider } from '@mico/ui/lib/ink'
import { render, screen } from '@testing-library/react'
import { AlertCircleIcon } from 'lucide-react'
import { describe, expect, it } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'

describe('Alert', () => {
  it('user encounters a warning alert when rendered with default role, then role alert exposes title and description', () => {
    render(
      <Alert variant="warning">
        <AlertCircleIcon aria-hidden="true" />
        <AlertTitle>API key missing</AlertTitle>
        <AlertDescription>Add a provider key in Settings to start chatting.</AlertDescription>
      </Alert>
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('data-slot', 'alert')
    expect(alert).toHaveAttribute('data-variant', 'warning')
    expect(screen.getByText('API key missing')).toHaveAttribute('data-slot', 'alert-title')
    expect(screen.getByText('Add a provider key in Settings to start chatting.')).toHaveAttribute(
      'data-slot',
      'alert-description'
    )
  })

  it('user renders a polite status update when overriding role to status, then it exposes role status instead of alert', () => {
    render(
      <Alert variant="success" role="status">
        <AlertTitle>Synced</AlertTitle>
        <AlertDescription>All providers are ready.</AlertDescription>
      </Alert>
    )

    expect(screen.getByRole('status')).toHaveAttribute('data-variant', 'success')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('user views a measured alert when ink is active, then an ink SVG frame mounts for standard variants and note paper', () => {
    mockLayoutBox(360, 72)

    render(
      <InkProvider>
        <Alert variant="destructive" seed="a1">
          <AlertTitle>Connection refused</AlertTitle>
        </Alert>
        <Alert variant="note" role="status" seed="a2">
          <AlertTitle>Tip</AlertTitle>
          <AlertDescription>Press Command+K to jump between sessions.</AlertDescription>
        </Alert>
      </InkProvider>
    )

    const destructive = screen.getByRole('alert')
    expect(destructive).toHaveAttribute('data-ink-ready', '')
    expect(destructive.querySelector('svg[data-ink="alert"]')).not.toBeNull()

    const note = screen.getByRole('status')
    expect(note).toHaveAttribute('data-variant', 'note')
    expect(note).toHaveAttribute('data-stock', 'note')
    expect(note.querySelector('svg[data-ink="card"]')).not.toBeNull()
  })

  it('user disables ink on an alert when ink is false, then crisp fallback styling renders without SVG layers', () => {
    mockLayoutBox(360, 72)

    render(
      <Alert variant="info" ink={false}>
        <AlertTitle>Offline mode</AlertTitle>
      </Alert>
    )

    const alert = screen.getByRole('alert')
    expect(alert).not.toHaveAttribute('data-ink-host')
    expect(alert.querySelector('svg[data-ink]')).toBeNull()
  })
})
