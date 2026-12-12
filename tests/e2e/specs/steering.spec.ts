import { expect, test } from '../fixtures/local-provider.fixture'
import { selectTheme } from '../utils/appearance'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'
import { selectWorkspace } from '../utils/workspace'

test('user corrects a streaming answer when text has arrived, then sees the change in place after restart', async ({
  app,
  provider
}, testInfo) => {
  const first = provider.enqueue({ type: 'text', text: 'Initial draft.', hold: true })
  provider.enqueue({ type: 'text', text: 'Updated draft.' })
  await composer(app.window).fill('Start a draft')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await expect(assistantMessages(app.window).last()).toContainText('Initial draft.')
  await composer(app.window).fill('Use plain English.')
  await app.window.getByRole('button', { name: 'Steer current reply' }).click()
  await expect(composer(app.window)).toHaveValue('')
  first.finish()
  const assertOrder = async (): Promise<void> => {
    const reply = assistantMessages(app.window).last()
    await expect(reply.getByTestId('answer-content')).toHaveText([
      'Initial draft.',
      'Updated draft.'
    ])
    await expect(reply).toHaveText(
      /Initial draft\..*Applied to this reply.*Use plain English\..*Updated draft\./s
    )
    await expect(app.window.getByText('Use plain English.', { exact: true })).toHaveCount(1)
  }
  await waitForReply(app.window, assistantMessages(app.window).last())
  await assertOrder()
  await app.window.screenshot({ path: testInfo.outputPath('steer-applied.png') })
  await app.window.getByRole('button', { name: 'Run history' }).click()
  const runs = app.window.getByRole('dialog', { name: 'Run history' })
  await expect(runs).toContainText('2 model steps')
  await expect(runs).toContainText('1 of 1 corrections applied')
  await expect(runs).toContainText('Usage unavailable')
  await expect(runs).toHaveCSS('opacity', '1')
  await app.window.screenshot({ path: testInfo.outputPath('run-history.png'), scale: 'css' })
  await app.window.keyboard.press('Escape')
  await app.relaunch()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await assertOrder()
})

test('user steers when approval is pending, then the correction follows the decision once', async ({
  app,
  provider
}, testInfo) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await selectTheme(page, 'Light')
  await selectWorkspace(app)
  provider.enqueue({
    type: 'tool',
    name: 'Write',
    id: 'write-note',
    input: { file_path: 'note.md', content: 'Draft' }
  })
  const reply = provider.enqueue({ type: 'text', text: 'Here is the revised draft.', hold: true })
  await composer(page).fill('Save the draft.')
  await page.getByRole('button', { name: 'Send message' }).click()
  const approval = page.getByRole('group', { name: 'Approval for Write', exact: true })
  await expect(approval).toBeVisible()
  const correction = 'Show the draft here instead.'
  await composer(page).fill(correction)
  const steer = page.getByRole('button', { name: 'Steer current reply' })
  await steer.focus()
  await page.keyboard.press('Enter')
  await expect(composer(page)).toHaveValue('')
  await expect(page.getByText('Waiting for the next model step', { exact: true })).toBeVisible()
  await expect(approval).toBeVisible()
  expect(provider.requests).toHaveLength(1)
  await page.screenshot({ path: testInfo.outputPath('steer-pending.png') })
  await approval.getByRole('button', { name: 'Deny', exact: true }).click()
  await reply.received
  expect(provider.requests[1].messages.slice(-2)).toMatchObject([
    { role: 'tool', tool_call_id: 'write-note' },
    { role: 'user', content: correction }
  ])
  await expect(page.getByText('Applied to this reply', { exact: true })).toBeVisible()
  reply.finish()
  await waitForReply(page, assistantMessages(page).last())
  await app.relaunch()
  const toggle = app.window.getByRole('button', { name: 'Toggle project conversations' }).first()
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(app.window.getByText(correction, { exact: true })).toHaveCount(1)
  provider.enqueue({ type: 'text', text: 'Ready.' })
  await sendUserMessage(app.window, 'Check the draft.')
  expect(
    provider.requests[2].messages.filter(({ content }) => content === correction)
  ).toHaveLength(1)
})

test('user stops when a correction is pending, then it stays out of later requests', async ({
  app,
  provider
}, testInfo) => {
  const page = app.window
  await selectTheme(page, 'Dark')
  await app.electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1000, 800)
  )
  const held = provider.enqueue({ type: 'text', text: 'Inspecting the draft.', hold: true })
  await composer(page).fill('Review.')
  await page.getByRole('button', { name: 'Send message' }).click()
  await expect(assistantMessages(page).last()).toContainText('Inspecting the draft.')
  const correction = 'Only look for spelling errors.'
  await composer(page).fill(correction)
  await page.screenshot({ path: testInfo.outputPath('steer-options-dark.png') })
  await page.getByRole('button', { name: 'Steer current reply' }).click()
  await expect(composer(page)).toHaveValue('')
  await page.getByRole('button', { name: 'Stop response' }).click()
  await held.closed
  await expect(page.getByText('Not applied', { exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('steer-stopped-dark.png') })
  await app.relaunch()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(app.window.getByText('Not applied', { exact: true })).toBeVisible()
  provider.enqueue({ type: 'text', text: 'Done.' })
  await sendUserMessage(app.window, 'New task.')
  expect(provider.requests).toHaveLength(2)
  expect(JSON.stringify(provider.requests.at(-1))).not.toContain(correction)
})
