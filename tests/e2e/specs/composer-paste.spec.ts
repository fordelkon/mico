import { expect, test } from '../fixtures/local-provider.fixture'
import { selectTheme } from '../utils/appearance'
import { assistantMessages, composer, waitForReply } from '../utils/chat'
import { editKeys } from '../utils/edit-keys'

/** Exercises the paste handler with synthetic clipboard data in Electron. */
async function pasteText(page: import('@playwright/test').Page, text: string): Promise<void> {
  await page.evaluate((payload) => {
    const input = document.querySelector('textarea[aria-label="Message"]')
    if (!(input instanceof HTMLTextAreaElement))
      throw new Error('The composer textarea is missing.')
    input.focus()
    const transfer = new DataTransfer()
    transfer.setData('text/plain', payload)
    input.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true })
    )
  }, text)
}

test('user pastes long text when drafting, then collapse, undo, copy, label repair, and expanded send all work', async ({
  app,
  provider
}) => {
  const longText = `error ${'x'.repeat(1_200)}`
  const input = composer(app.window)
  await input.click()
  await pasteText(app.window, longText)

  // The draft holds one short visible label with a unique ID; the mirror
  // paints the same glyphs so the caret width never changes.
  const label = await input.inputValue()
  expect(label).toMatch(/^\[Pasted text #1 \(1,206 characters\)\]$/)
  await expect(
    app.window
      .getByRole('main', { name: 'Main content', exact: true })
      .locator('[data-token-kind="paste"]')
  ).toHaveText(label)

  // Native undo/redo covers the capture transaction, and the exact unique
  // label re-associates the full payload after any undo/redo order.
  await input.press(editKeys.undo)
  await expect(input).toHaveValue('')
  await input.press(editKeys.redo)
  await expect(input).toHaveValue(label)

  // Exercise the real copy handler without reading or replacing the OS clipboard.
  await input.press(editKeys.selectAll)
  const copy = await input.evaluate((element) => {
    const clipboardData = new DataTransfer()
    const event = new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true })
    element.dispatchEvent(event)
    return { defaultPrevented: event.defaultPrevented, text: clipboardData.getData('text/plain') }
  })
  expect(copy).toEqual({ defaultPrevented: true, text: longText })

  // Settings unmounts the composer. Returning with the same draft must align
  // the visible mirror with the native caret before any further input.
  for (const appearance of ['Light', 'Dark'] as const) {
    await selectTheme(app.window, appearance)
    await expect(input).toHaveValue(label)
    for (const width of [1_000, 1_200]) {
      await app.electronApp.evaluate(({ BrowserWindow }, nextWidth) => {
        const win = BrowserWindow.getAllWindows()[0]
        if (win.isMaximized()) win.unmaximize()
        win.setSize(nextWidth, 800)
      }, width)
      await expect
        .poll(() =>
          input.evaluate((element) => {
            const mirror = document.querySelector('.chat-composer__mirror')
            if (!(mirror instanceof HTMLDivElement)) return ['missing mirror']
            const inputStyle = getComputedStyle(element)
            const mirrorStyle = getComputedStyle(mirror)
            const mismatches = [
              'font-family',
              'font-size',
              'line-height',
              'padding-top',
              'padding-left',
              'white-space',
              'overflow-wrap'
            ].filter(
              (property) =>
                inputStyle.getPropertyValue(property) !== mirrorStyle.getPropertyValue(property)
            )
            if (mirror.clientWidth !== element.clientWidth) mismatches.push('width')
            return mismatches
          })
        )
        .toEqual([])
    }
    await app.electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      if (win.isMaximized()) win.unmaximize()
      win.setSize(1_000, 800)
    })
  }

  // Breaking the label keeps the payload in the draft, surfaces an actionable
  // alert, and repairs through one native undoable edit transaction.
  await input.evaluate((element) => {
    if (!(element instanceof HTMLTextAreaElement))
      throw new Error('The composer input is not a textarea.')
    element.focus()
    element.setSelectionRange(4, 4)
  })
  await input.pressSequentially('x')
  expect(await input.inputValue()).not.toBe(label)
  await expect(app.window.getByRole('alert').filter({ hasText: 'pasted text' })).toBeVisible()
  await expect(app.window.getByRole('button', { name: 'Send message' })).toBeEnabled()
  await app.window.getByRole('button', { name: 'Restore pasted text' }).click()
  await expect(input).toHaveValue(label)
  await input.press(editKeys.undo)
  expect(await input.inputValue()).not.toBe(label)
  await app.window.getByRole('button', { name: 'Restore pasted text' }).click()
  await expect(input).toHaveValue(label)

  // Sending expands the token: the provider receives the original text and
  // the draft clears with its token metadata.
  await input.evaluate((element) => {
    if (!(element instanceof HTMLTextAreaElement))
      throw new Error('The composer input is not a textarea.')
    element.focus()
    element.setSelectionRange(element.value.length, element.value.length)
  })
  await input.pressSequentially('Explain this log')
  const turn = provider.enqueue({ type: 'text', text: 'It is an error log.' })
  await app.window.getByRole('button', { name: 'Send message', exact: true }).click()
  const request = await turn.received
  expect(request.messages.at(-1)).toMatchObject({
    role: 'user',
    content: `${longText}Explain this log`
  })
  await expect(input).toHaveValue('')
  await waitForReply(app.window, assistantMessages(app.window).last())
})
