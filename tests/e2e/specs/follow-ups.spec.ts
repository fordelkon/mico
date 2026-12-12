import { expect, test } from '../fixtures/local-provider.fixture'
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

test('user stops work when messages are queued, then pending messages wait for confirmation after restart', async ({
  app,
  provider
}, testInfo) => {
  const held = provider.enqueue({ type: 'text', text: 'Still working.', hold: true })
  await composer(app.window).fill('Start a task')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await expect(assistantMessages(app.window).last()).toContainText('Still working.')
  for (const text of ['Skip this', 'Finish this']) {
    await composer(app.window).fill(text)
    await app.window.getByRole('button', { name: 'Queue message' }).click()
    await expect(composer(app.window)).toHaveValue('')
  }
  await app.window.getByRole('button', { name: 'Stop response' }).click()
  await held.closed
  await expect(app.window.getByRole('button', { name: 'Resume queue' })).toBeEnabled()
  await app.relaunch()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await app.window.getByRole('button', { name: 'Remove message 1' }).click()
  await expect(app.window.getByText('Skip this')).toHaveCount(0)
  await app.window.screenshot({ path: testInfo.outputPath('paused.png') })
  expect(provider.requests).toHaveLength(1)
  provider.enqueue({ type: 'text', text: 'Finished.' })
  await app.window.getByRole('button', { name: 'Resume queue' }).click()
  await expect(assistantMessages(app.window).last()).toContainText('Finished.')
  await waitForReply(app.window, assistantMessages(app.window).last())
  expect(provider.requests).toHaveLength(2)
  expect(provider.requests[1].messages.findLast(({ role }) => role === 'user')?.content).toBe(
    'Finish this'
  )
})
