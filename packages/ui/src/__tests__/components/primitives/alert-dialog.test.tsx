import '@testing-library/jest-dom/vitest'

import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IconTooltipButton } from '../../../components/composites/icon-tooltip-button'
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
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
  SheetTrigger,
  SheetContent,
  SheetDescription,
  SheetTitle
} from '../../../components/primitives/sheet'
import { InkProvider } from '../../../lib/ink'

function createRect(width: number, height: number): DOMRect {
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
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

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

  it('user cancels the dialog when it is open, then nothing is deleted', async () => {
    const user = userEvent.setup()
    function DeleteAction() {
      const [deleted, setDeleted] = useState(false)

      return (
        <>
          <AlertDialog open>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete conversation?</AlertDialogTitle>
                <AlertDialogDescription>This action cannot be undone.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={() => setDeleted(true)}>Delete</AlertDialogAction>
              </AlertDialogFooter>
              <p>{deleted ? 'Deleted' : 'Pending'}</p>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )
    }

    render(<DeleteAction />)

    expect(screen.getByRole('alertdialog', { name: 'Delete conversation?' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('Pending')).toBeVisible()
  })

  it('user confirms the dialog when it is open, then the item is deleted', async () => {
    const user = userEvent.setup()
    function DeleteAction() {
      const [deleted, setDeleted] = useState(false)

      return (
        <>
          <AlertDialog open>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete conversation?</AlertDialogTitle>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogAction onClick={() => setDeleted(true)}>Delete</AlertDialogAction>
              </AlertDialogFooter>
              <p>{deleted ? 'Deleted' : 'Pending'}</p>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )
    }

    render(<DeleteAction />)

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.getByText('Deleted')).toBeVisible()
  })

  it('user opens an alert dialog when inside InkProvider, then it applies no-drag, propagates scope, and draws dialog ink', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(360, 220))

    render(
      <InkProvider density="compact" motion="reduced">
        <AlertDialog open>
          <AlertDialogContent seed="alert-seed">
            <AlertDialogTitle>Confirm reset</AlertDialogTitle>
            <AlertDialogDescription>Resets all workspace defaults.</AlertDialogDescription>
          </AlertDialogContent>
        </AlertDialog>
      </InkProvider>
    )

    const alertDialog = screen.getByRole('alertdialog', { name: 'Confirm reset' })

    expect(alertDialog.className).toContain('[-webkit-app-region:no-drag]')
    expect(alertDialog).toHaveAttribute('data-density', 'compact')
    expect(alertDialog).toHaveAttribute('data-motion', 'reduced')
    expect(alertDialog).toHaveAttribute('data-ink-ready', '')
    expect(alertDialog.querySelector('svg[data-ink="dialog"]')).not.toBeNull()
  })

  it('user opens a dialog when inside InkProvider, then it applies no-drag, propagates scope, and draws dialog ink', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(360, 220))

    render(
      <InkProvider density="compact" motion="reduced">
        <Dialog open>
          <DialogContent seed="dialog-seed">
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
      </InkProvider>
    )

    const dialog = screen.getByRole('dialog', { name: 'Settings' })
    const closeButton = screen.getByRole('button', { name: 'Close' })
    const body = screen.getByText('Scrollable body content')

    expect(dialog.className).toContain('[app-region:no-drag]')
    expect(dialog.className).toContain('[-webkit-app-region:no-drag]')
    expect(dialog.className).toContain('data-ink-ready:shadow-ll-paper')
    expect(dialog).toHaveAttribute('data-density', 'compact')
    expect(dialog).toHaveAttribute('data-motion', 'reduced')
    expect(dialog).toHaveAttribute('data-ink-ready', '')
    expect(dialog.querySelector('svg[data-ink="dialog"]')).not.toBeNull()
    expect(body).toHaveAttribute('data-slot', 'dialog-body')
    expect(closeButton).not.toHaveAttribute('data-ink-host')
    expect(closeButton.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user opens a sheet when inside InkProvider, then it applies no-drag, propagates scope, and draws paper ink', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(360, 220))

    render(
      <InkProvider density="compact" motion="reduced">
        <Sheet open>
          <SheetContent seed="sheet-seed">
            <SheetTitle>Inspector</SheetTitle>
            <SheetDescription>Inspect thread details.</SheetDescription>
          </SheetContent>
        </Sheet>
      </InkProvider>
    )

    const sheet = screen.getByRole('dialog', { name: 'Inspector' })
    const closeButton = screen.getByRole('button', { name: 'Close' })

    expect(sheet.className).toContain('[app-region:no-drag]')
    expect(sheet.className).toContain('[-webkit-app-region:no-drag]')
    expect(sheet).toHaveAttribute('data-density', 'compact')
    expect(sheet).toHaveAttribute('data-motion', 'reduced')
    expect(sheet).toHaveAttribute('data-ink-ready', '')
    expect(sheet.querySelector('svg[data-ink="dialog"]')).not.toBeNull()
    expect(closeButton).not.toHaveAttribute('data-ink-host')
    expect(closeButton.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user opens modal overlays when ink is disabled, then no SVG ink layer mounts', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(createRect(360, 220))

    const { unmount: unmountAlert } = render(
      <AlertDialog open>
        <AlertDialogContent ink={false}>
          <AlertDialogTitle>Plain alert</AlertDialogTitle>
          <AlertDialogDescription>No ink framing.</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>
    )
    const alertDialog = screen.getByRole('alertdialog', { name: 'Plain alert' })
    expect(alertDialog).not.toHaveAttribute('data-ink-ready')
    expect(alertDialog.querySelector('svg[data-ink="dialog"]')).toBeNull()
    unmountAlert()

    const { unmount: unmountDialog } = render(
      <Dialog open>
        <DialogContent ink={false}>
          <DialogTitle>Plain dialog</DialogTitle>
          <DialogDescription>No ink framing.</DialogDescription>
        </DialogContent>
      </Dialog>
    )
    const dialog = screen.getByRole('dialog', { name: 'Plain dialog' })
    expect(dialog).not.toHaveAttribute('data-ink-ready')
    expect(dialog.querySelector('svg[data-ink="dialog"]')).toBeNull()
    unmountDialog()

    render(
      <Sheet open>
        <SheetContent ink={false}>
          <SheetTitle>Plain sheet</SheetTitle>
          <SheetDescription>No ink framing.</SheetDescription>
        </SheetContent>
      </Sheet>
    )
    const sheet = screen.getByRole('dialog', { name: 'Plain sheet' })
    expect(sheet).not.toHaveAttribute('data-ink-ready')
    expect(sheet.querySelector('svg[data-ink="dialog"]')).toBeNull()
  })
})
