import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

import { mockLayoutBox } from '../../../../test/layout'
import { IconTooltipButton } from '../../../components/composites/icon-tooltip-button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '../../../components/primitives/alert-dialog'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../../../components/primitives/dialog'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger
} from '../../../components/primitives/sheet'
import { InkProvider } from '../../../lib/ink'

function DeleteAction() {
  const [deleted, setDeleted] = useState(false)

  return (
    <>
      <AlertDialog defaultOpen>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete conversation?</AlertDialogTitle>
            <AlertDialogDescription>This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => setDeleted(true)}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <output>{deleted ? 'Deleted' : 'Pending'}</output>
    </>
  )
}

const modalOverlayCases = [
  {
    name: 'alert dialog',
    role: 'alertdialog' as const,
    title: 'Confirm reset',
    expectedClasses: ['[-webkit-app-region:no-drag]'],
    expectedBody: null,
    renderOverlay: (ink: boolean) => (
      <AlertDialog open>
        <AlertDialogContent ink={ink} seed="alert-seed">
          <AlertDialogTitle>Confirm reset</AlertDialogTitle>
          <AlertDialogDescription>Resets all workspace defaults.</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>
    )
  },
  {
    name: 'dialog',
    role: 'dialog' as const,
    title: 'Settings',
    expectedClasses: [
      '[app-region:no-drag]',
      '[-webkit-app-region:no-drag]',
      'data-ink-ready:shadow-ll-paper'
    ],
    expectedBody: 'Scrollable body content',
    renderOverlay: (ink: boolean) => (
      <Dialog open>
        <DialogContent ink={ink} seed="dialog-seed">
          <DialogHeader>
            <DialogTitle>Settings</DialogTitle>
            <DialogDescription>Configure preferences.</DialogDescription>
          </DialogHeader>
          <DialogBody>Scrollable body content</DialogBody>
          <DialogFooter>
            <button type="button">Save</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  },
  {
    name: 'sheet',
    role: 'dialog' as const,
    title: 'Inspector',
    expectedClasses: ['[app-region:no-drag]', '[-webkit-app-region:no-drag]'],
    expectedBody: null,
    renderOverlay: (ink: boolean) => (
      <Sheet open>
        <SheetContent ink={ink} seed="sheet-seed">
          <SheetTitle>Inspector</SheetTitle>
          <SheetDescription>Inspect thread details.</SheetDescription>
        </SheetContent>
      </Sheet>
    )
  }
] as const

describe('AlertDialog', () => {
  it.each([
    {
      name: 'alert dialog',
      Root: AlertDialog,
      Trigger: AlertDialogTrigger,
      Content: AlertDialogContent,
      Title: AlertDialogTitle,
      Description: AlertDialogDescription
    },
    {
      name: 'sheet',
      Root: Sheet,
      Trigger: SheetTrigger,
      Content: SheetContent,
      Title: SheetTitle,
      Description: SheetDescription
    }
  ])(
    'user presses Escape when a $name is open, then the trigger regains focus without its tooltip',
    async ({ Root, Trigger, Content, Title, Description }) => {
      const user = userEvent.setup()
      render(
        <Root>
          <Trigger asChild>
            <IconTooltipButton label="Review changes" icon={<svg />} />
          </Trigger>
          <Content>
            <Title>Changes</Title>
            <Description>Review your changes.</Description>
            <button type="button">More information</button>
          </Content>
        </Root>
      )
      const button = screen.getByRole('button', { name: 'Review changes' })
      await user.tab()
      expect(screen.getByRole('tooltip')).toHaveTextContent('Review changes')
      await user.keyboard('{Enter}')
      expect(screen.getByText('Review your changes.')).toBeVisible()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(button).toHaveFocus())
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    }
  )

  it('user cancels the dialog when it is open, then the dialog closes and nothing is deleted', async () => {
    const user = userEvent.setup()
    render(<DeleteAction />)

    expect(screen.getByRole('alertdialog', { name: 'Delete conversation?' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Pending')
  })

  it('user confirms the dialog when it is open, then the dialog closes and the item is deleted', async () => {
    const user = userEvent.setup()
    render(<DeleteAction />)

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Deleted')
  })

  it.each(modalOverlayCases)(
    'user opens a $name when inside InkProvider, then it applies no-drag, propagates scope, and draws dialog ink',
    ({ role, title, expectedClasses, expectedBody, renderOverlay }) => {
      mockLayoutBox(360, 220)

      render(
        <InkProvider density="compact" motion="reduced">
          {renderOverlay(true)}
        </InkProvider>
      )

      const overlay = screen.getByRole(role, { name: title })
      for (const cls of expectedClasses) {
        expect(overlay.className).toContain(cls)
      }
      expect(overlay).toHaveAttribute('data-density', 'compact')
      expect(overlay).toHaveAttribute('data-motion', 'reduced')
      expect(overlay).toHaveAttribute('data-ink-ready', '')
      expect(overlay.querySelector('svg[data-ink="dialog"]')).not.toBeNull()
      expect(overlay.querySelector('[data-slot="dialog-body"]')?.textContent ?? null).toBe(
        expectedBody
      )
      for (const closeButton of screen.queryAllByRole('button', { name: 'Close' })) {
        expect(closeButton).not.toHaveAttribute('data-ink-host')
        expect(closeButton.querySelector('svg[data-ink]')).toBeNull()
      }
    }
  )

  it.each(modalOverlayCases)(
    'user opens a $name when ink is disabled, then no SVG ink layer mounts',
    ({ role, title, renderOverlay }) => {
      mockLayoutBox(360, 220)

      render(renderOverlay(false))

      const overlay = screen.getByRole(role, { name: title })
      expect(overlay).not.toHaveAttribute('data-ink-ready')
      expect(overlay.querySelector('svg[data-ink="dialog"]')).toBeNull()
    }
  )
})
