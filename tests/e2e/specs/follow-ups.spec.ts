import { expect, test } from '../fixtures/local-provider.fixture'
import { selectTheme } from '../utils/appearance'
import { assistantMessages, composer, waitForReply } from '../utils/chat'

test('user queues messages when a reply is streaming, then edited follow-ups run in order across navigation', async ({
  app,
  provider
}, testInfo) => {
  const page = app.window
  const held = provider.enqueue({ type: 'text', text: 'Checking files.', hold: true })
  await composer(page).fill('Investigate')
  await page.getByRole('button', { name: 'Send message' }).click()
  await expect(assistantMessages(page).last()).toContainText('Checking files.')
  await composer(page).fill('Review tests')
  await page.getByRole('button', { name: 'Queue message' }).click()
  await expect(composer(page)).toHaveValue('')
  await composer(page).fill('Summarize')
  await composer(page).press('ControlOrMeta+Enter')
  const queue = page.getByRole('region', { name: 'Follow-up queue' })
  await expect(queue).toContainText('Summarize')
  await queue.getByRole('button', { name: 'Edit message 1' }).click()
  await queue.getByRole('textbox').fill('Review Windows tests')
  await queue.getByRole('button', { name: 'Save' }).click()
  await expect(queue).toContainText('Review Windows tests')
  await page.screenshot({ path: testInfo.outputPath('queued.png') })
  await page.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(queue).toHaveCount(0)
  provider.enqueue({ type: 'text', text: 'Reviewed.' })
  const last = provider.enqueue({ type: 'text', text: 'Summary ready.', hold: true })
  held.finish()
  await expect
    .poll(() =>
      provider.requests.map(
        (request) => request.messages.findLast(({ role }) => role === 'user')?.content
      )
    )
    .toEqual(['Investigate', 'Review Windows tests', 'Summarize'])
  await page.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  last.finish()
  await expect(assistantMessages(page)).toHaveCount(3)
  await waitForReply(page, assistantMessages(page).last())
  await expect(queue).toHaveCount(0)
})

test('user pauses while editing when a reply finishes, then only the saved revision runs on resume', async ({
  app,
  provider
}, testInfo) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await selectTheme(page, 'Dark')
  await app.electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1000, 800)
  )
  const held = provider.enqueue({ type: 'text', text: 'Reviewing changes.', hold: true })
  await composer(page).fill('Check the changes')
  await page.getByRole('button', { name: 'Send message' }).click()
  await expect(assistantMessages(page).last()).toContainText('Reviewing changes.')
  const original = `Verify this path\n${'a'.repeat(400)}.ts`
  await composer(page).fill(original)
  await composer(page).press('ControlOrMeta+Enter')
  const queue = page.getByRole('region', { name: 'Follow-up queue' })
  const preview = queue.getByRole('button', { name: 'Preview message 1' })
  await preview.press('Enter')
  await expect(queue.getByText(original, { exact: true })).toBeVisible()
  expect(await queue.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('queue-preview-dark.png') })
  await preview.press('Enter')
  const edit = queue.getByRole('button', { name: 'Edit message 1' })
  await edit.press('Enter')
  const editor = queue.getByRole('textbox', { name: 'Edit follow-up' })
  await expect(editor).toHaveValue(original)
  await editor.fill('Discard this')
  await editor.press('Escape')
  await expect(edit).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await edit.press('Enter')
  await expect(editor).toHaveValue(original)
  held.finish()
  await waitForReply(page, assistantMessages(page).last())
  await queue.getByRole('button', { name: 'Pause queue' }).click()
  for (const command of ['/compact', '/context']) {
    await editor.fill(command)
    await expect(queue.getByRole('button', { name: 'Save' })).toBeDisabled()
    await expect(queue.getByRole('alert')).toContainText(command)
  }
  await editor.fill('Verify all TypeScript files')
  await editor.press('ControlOrMeta+Enter')
  await expect(queue).toContainText('Verify all TypeScript files')
  await queue.getByRole('button', { name: 'Collapse queue' }).click()
  await expect(edit).toBeHidden()
  expect(provider.requests).toHaveLength(1)
  const followUp = provider.enqueue({ type: 'text', text: 'Files verified.' })
  await queue.getByRole('button', { name: 'Resume queue' }).click()
  const request = await followUp.received
  expect(request.messages.findLast(({ role }) => role === 'user')?.content).toBe(
    'Verify all TypeScript files'
  )
  await expect(assistantMessages(page).last()).toContainText('Files verified.')
  await waitForReply(page, assistantMessages(page).last())
  await expect(queue).toHaveCount(0)
})

test('user reorders messages when stopped, then the saved order waits for confirmation after restart', async ({
  app,
  provider
}, testInfo) => {
  const held = provider.enqueue({ type: 'text', text: 'Still working.', hold: true })
  await composer(app.window).fill('Start a task')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await expect(assistantMessages(app.window).last()).toContainText('Still working.')
  for (const text of ['Skip this', 'Finish this', 'Run checks', 'Review files']) {
    await composer(app.window).fill(text)
    await app.window.getByRole('button', { name: 'Queue message' }).click()
    await expect(composer(app.window)).toHaveValue('')
  }
  await app.window.getByRole('button', { name: 'Stop response' }).click()
  await held.closed
  await expect(app.window.getByRole('button', { name: 'Resume queue' })).toBeEnabled()
  const queue = app.window.getByRole('region', { name: 'Follow-up queue' })
  await queue.getByRole('button', { name: 'Move message 4 up' }).click()
  const moved = queue.getByRole('button', { name: 'Preview message 3' })
  await expect(moved).toBeFocused()
  await expect(moved).toContainText('Review files')
  await moved.press('Alt+ArrowUp')
  await expect(queue.getByRole('button', { name: 'Preview message 2' })).toBeFocused()
  await queue.getByRole('button', { name: 'Move message 3 down' }).click()
  await expect(queue.getByRole('button', { name: 'Preview message 4' })).toContainText(
    'Finish this'
  )
  await app.relaunch()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  const restored = app.window.getByRole('region', { name: 'Follow-up queue' })
  await expect(restored.getByRole('listitem')).toHaveText([
    /Skip this/,
    /Review files/,
    /Run checks/,
    /Finish this/
  ])
  await app.window.getByRole('button', { name: 'Remove message 1' }).click()
  await expect(app.window.getByText('Skip this')).toHaveCount(0)
  await app.window.screenshot({ path: testInfo.outputPath('paused.png') })
  expect(provider.requests).toHaveLength(1)
  provider.enqueue({ type: 'text', text: 'Reviewed.' })
  provider.enqueue({ type: 'text', text: 'Passed.' })
  provider.enqueue({ type: 'text', text: 'Finished.' })
  await app.window.getByRole('button', { name: 'Resume queue' }).click()
  await expect(assistantMessages(app.window).last()).toContainText('Finished.')
  await waitForReply(app.window, assistantMessages(app.window).last())
  expect(
    provider.requests.map(
      (request) => request.messages.findLast(({ role }) => role === 'user')?.content
    )
  ).toEqual(['Start a task', 'Review files', 'Run checks', 'Finish this'])
})
