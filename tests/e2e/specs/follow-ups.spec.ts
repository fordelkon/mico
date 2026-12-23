import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, waitForReply } from '../utils/chat'

test('user queues messages when a reply is streaming, then edited follow-ups run in order across navigation', async ({
  app,
  provider
}) => {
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

test('user reorders messages when stopped, then the saved order waits for confirmation after restart', async ({
  app,
  provider
}) => {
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
