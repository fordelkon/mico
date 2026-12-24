import type { Page } from '@playwright/test'

import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, sendUserMessage } from '../utils/chat'
import type { startLocalProvider } from '../utils/local-provider'

async function prepareConversation(
  window: Page,
  provider: Awaited<ReturnType<typeof startLocalProvider>>
): Promise<void> {
  provider.enqueue({ type: 'text', text: 'Original answer.' })
  await sendUserMessage(window, 'Original question')
}

const main = (window: Page) => window.getByRole('main', { name: 'Main content', exact: true })
const conversationRow = (window: Page) =>
  window
    .getByRole('listitem')
    .filter({ has: window.getByRole('button', { name: 'E2E conversation', exact: true }) })

/** Complete the /compact slash command through the composer autocomplete. */
const runCompactCommand = async (window: Page): Promise<void> => {
  await composer(window).fill('/comp')
  const commands = window.getByRole('region', { name: 'Commands and skills' })
  await expect(commands.getByRole('option', { name: /Summarize conversation/ })).toBeVisible()
  await composer(window).press('Tab')
  await expect(composer(window)).toHaveValue('/compact ')
  await composer(window).press('Enter')
}

test('user compacts and cancels context when a conversation is settled, then history stays intact', async ({
  app,
  provider
}) => {
  await prepareConversation(app.window, provider)
  const row = conversationRow(app.window)
  await row.hover()
  await row.getByRole('button', { name: 'More actions' }).click()
  await expect(
    app.window.getByRole('menuitem', { name: 'Compact context', exact: true })
  ).toHaveCount(0)
  await expect(
    app.window.getByRole('menuitem', { name: 'Cancel summary', exact: true })
  ).toHaveCount(0)
  await expect(app.window.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible()
  await app.window.keyboard.press('Escape')
  await row
    .getByRole('button', { name: 'E2E conversation', exact: true })
    .click({ button: 'right' })
  await expect(
    app.window.getByRole('menuitem', { name: 'Compact context', exact: true })
  ).toHaveCount(0)
  await expect(
    app.window.getByRole('menuitem', { name: 'Cancel summary', exact: true })
  ).toHaveCount(0)
  await app.window.keyboard.press('Escape')

  const summary = provider.enqueue({
    type: 'text',
    text: 'The user asked a question and received an answer.',
    hold: true
  })
  await runCompactCommand(app.window)
  await summary.received
  await expect(main(app.window).getByRole('status')).toContainText('Summarizing conversation…')
  await expect(
    main(app.window).getByRole('button', { name: 'Cancel summary', exact: true })
  ).toBeVisible()
  await expect(composer(app.window)).toBeDisabled()
  await expect(row.getByRole('status')).toHaveCount(0)
  await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(main(app.window).getByText('Summarizing conversation…')).toHaveCount(0)
  await expect(row.getByRole('status')).toHaveCount(0)
  await row.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(main(app.window).getByRole('status')).toContainText('Summarizing conversation…')
  await main(app.window).getByRole('button', { name: 'Cancel summary', exact: true }).click()
  await summary.closed
  await expect(main(app.window).getByRole('status')).toContainText('Summary cancelled.')
  await expect(main(app.window).getByRole('alert')).toHaveCount(0)
  await expect(assistantMessages(app.window)).toHaveCount(1)
  provider.enqueue({ type: 'text', text: 'After cancellation.' })
  await sendUserMessage(app.window, 'Send immediately after cancellation')
})

test('user runs /compact when an empty summary falls back and a checkpoint succeeds, then drafts and restart context hold', async ({
  app,
  provider
}) => {
  await prepareConversation(app.window, provider)
  // An empty cached-context summary falls back to a separate JSONL request.
  provider.enqueue({ type: 'text', text: '' })
  provider.enqueue({ type: 'text', text: '' })
  await runCompactCommand(app.window)
  await expect(main(app.window).getByRole('alert')).toContainText('empty summary')
  const replies = assistantMessages(app.window)
  await expect(replies).toHaveCount(1)
  await expect(replies.getByTestId('answer-content')).toHaveText('Original answer.')

  const row = conversationRow(app.window)
  await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(assistantMessages(app.window)).toHaveCount(0)
  const draft = 'Keep this question for later'
  await composer(app.window).fill(draft)
  await row.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(assistantMessages(app.window)).toHaveCount(1)

  const summaryText = 'The questions and answers are summarized.'
  provider.enqueue({ type: 'text', text: summaryText })
  await runCompactCommand(app.window)
  await expect(main(app.window).getByRole('status')).toContainText('Conversation summarized.')
  await expect(composer(app.window)).toHaveValue('')
  await expect(main(app.window).getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible()
  await expect(assistantMessages(app.window)).toHaveCount(1)
  await expect(row.getByRole('status')).toHaveCount(0)
  await expect(row.getByRole('alert')).toHaveCount(0)
  await main(app.window).getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(main(app.window).getByRole('status')).toHaveCount(0)
  await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(composer(app.window)).toHaveValue(draft)

  // Verify the accepted SQLite checkpoint survives restart and shapes the next outbound request.
  await app.relaunch()
  await conversationRow(app.window)
    .getByRole('button', { name: 'E2E conversation', exact: true })
    .click()
  await expect(assistantMessages(app.window)).toHaveCount(1)
  const nextTurn = provider.enqueue({ type: 'text', text: 'Continued from checkpoint.' })
  await sendUserMessage(app.window, 'Continue after restart')
  const request = await nextTurn.received
  expect(request.messages).toContainEqual(
    expect.objectContaining({
      role: 'user',
      content: expect.stringContaining(summaryText)
    })
  )
  expect(request.messages.map(({ content }) => content ?? '').join('\n')).not.toContain(
    'Original question'
  )
  expect(request.messages.at(-1)).toMatchObject({
    role: 'user',
    content: 'Continue after restart'
  })
})
