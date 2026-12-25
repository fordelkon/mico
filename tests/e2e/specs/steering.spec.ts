import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'
import { selectWorkspace } from '../utils/workspace'

test('user steers or stops streaming answers when text has arrived, then applied and dropped corrections persist across restart', async ({
  app,
  provider
}) => {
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
    const reply = assistantMessages(app.window).first()
    await expect(reply.getByTestId('answer-content')).toHaveText([
      'Initial draft.',
      'Updated draft.'
    ])
    await expect(reply).toHaveText(
      /Initial draft\..*Applied.*Use plain English\..*Updated draft\./s
    )
    await expect(app.window.getByText('Use plain English.', { exact: true })).toHaveCount(1)
  }
  await waitForReply(app.window, assistantMessages(app.window).first())
  await assertOrder()
  await app.window.getByRole('button', { name: /^Context/ }).click()
  const dock = app.window.getByRole('complementary', { name: 'Workspace inspector' })
  await expect(dock).toContainText('Context projection')
  await expect(dock).toContainText('Message 1 / Step 2')
  await expect(dock).toContainText('System prompt')
  await expect(dock).toHaveCSS('opacity', '1')
  await dock.getByRole('tab', { name: /Pipeline/ }).click()
  await expect(dock).toContainText('Dynamic assembly decisions')
  await dock.getByRole('tab', { name: /Runs/ }).click()
  await expect(dock).toContainText('2 steps')
  await expect(dock).toContainText('1 of 1 corrections applied')
  await expect(dock).not.toContainText('Usage unavailable')
  await dock.getByRole('button', { name: /Step 1/ }).click()
  await expect(dock).toContainText('Message 1 / Step 1')
  await dock.getByRole('button', { name: 'Close workspace panel' }).click()
  await expect(dock).toBeHidden()

  const held = provider.enqueue({ type: 'text', text: 'Inspecting the draft.', hold: true })
  await composer(app.window).fill('Review.')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await expect(assistantMessages(app.window).last()).toContainText('Inspecting the draft.')
  const droppedCorrection = 'Only look for spelling errors.'
  await composer(app.window).fill(droppedCorrection)
  await app.window.getByRole('button', { name: 'Steer current reply' }).click()
  await expect(composer(app.window)).toHaveValue('')
  await app.window.getByRole('button', { name: 'Stop response' }).click()
  await held.closed
  await expect(app.window.getByText('Not applied', { exact: true })).toBeVisible()

  await app.relaunch()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await assertOrder()
  await expect(app.window.getByText('Not applied', { exact: true })).toBeVisible()
  await app.window.getByRole('button', { name: /^Context/ }).click()
  const reopenedDock = app.window.getByRole('complementary', { name: 'Workspace inspector' })
  await expect(reopenedDock).toContainText('Context projection')
  await expect(reopenedDock).toContainText('Start a draft')
  await app.window.keyboard.press('Escape')
  await expect(reopenedDock).toBeHidden()
  provider.enqueue({ type: 'text', text: 'Done.' })
  await sendUserMessage(app.window, 'New task.')
  expect(provider.requests).toHaveLength(4)
  expect(JSON.stringify(provider.requests.at(-1))).not.toContain(droppedCorrection)
})

test('user steers when approval is pending, then the correction follows the decision once', async ({
  app,
  provider
}) => {
  const page = app.window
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
  await expect(page.getByText('Pending', { exact: true })).toBeVisible()
  await expect(approval).toBeVisible()
  expect(provider.requests).toHaveLength(1)
  await approval.getByRole('button', { name: 'Deny', exact: true }).click()
  await reply.received
  expect(provider.requests[1].messages.slice(-2)).toMatchObject([
    { role: 'tool', tool_call_id: 'write-note' },
    { role: 'user', content: correction }
  ])
  await expect(page.getByText('Applied', { exact: true })).toBeVisible()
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
