import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, sendUserMessage } from '../utils/chat'

test.describe('Persistence across restart', () => {
  test('user sees completed and clean-EOF partial replies when restarting, then transcript and failure state persist', async ({
    app,
    provider
  }) => {
    provider.enqueue({ type: 'text', text: 'A complete persisted answer.' })
    const completedPrompt = 'Reply with the single word: OK.'
    await sendUserMessage(app.window, completedPrompt)

    const rowTitle = app.window.locator('.conversation-row__title').first()
    await expect(rowTitle).toBeVisible()
    await expect(rowTitle).toHaveText('E2E conversation')

    const partialResponse = provider.enqueue({
      type: 'text',
      text: 'An unfinished persisted answer.',
      hold: true
    })
    await composer(app.window).fill('Keep this incomplete answer')
    await app.window.getByRole('button', { name: 'Send message' }).click()
    const partial = assistantMessages(app.window).last()
    await expect(partial.getByTestId('answer-content')).toHaveText(
      'An unfinished persisted answer.'
    )
    partialResponse.close()
    await partialResponse.closed
    await expect(app.window.getByRole('alert')).toBeVisible()
    await expect(app.window.getByRole('button', { name: 'Try again' })).toBeVisible()
    await expect(app.window.getByRole('button', { name: 'Stop response' })).toBeHidden()
    await expect(partial.getByRole('button', { name: 'Copy message' })).toHaveCount(0)

    const relaunchedWindow = await app.relaunch()
    await expect(relaunchedWindow.locator('.conversation-row__title').first()).toHaveText(
      'E2E conversation'
    )
    // The title can coincide with a titlebar button's name, so scope the row
    // click to the conversation list inside the sidebar.
    await relaunchedWindow
      .getByLabel('Sidebar', { exact: true })
      .getByRole('button', { name: 'E2E conversation', exact: true })
      .click()

    await expect(relaunchedWindow.locator('[data-slot="message"]')).toHaveCount(4)
    await expect(relaunchedWindow.getByText(completedPrompt, { exact: true })).toBeVisible()
    const restoredReplies = assistantMessages(relaunchedWindow)
    await expect(restoredReplies).toHaveCount(2)
    await expect(restoredReplies.first().getByTestId('answer-content')).toHaveText(
      'A complete persisted answer.'
    )
    await expect(
      restoredReplies.first().getByRole('button', { name: 'Copy message' })
    ).toBeAttached()
    await expect(restoredReplies.last().getByTestId('answer-content')).toHaveText(
      'An unfinished persisted answer.'
    )
    await expect(restoredReplies.last().getByRole('button', { name: 'Copy message' })).toHaveCount(
      0
    )
    await expect(relaunchedWindow.getByRole('alert')).toBeVisible()
    await expect(relaunchedWindow.getByRole('button', { name: 'Try again' })).toBeVisible()
    await expect(
      relaunchedWindow
        .getByTestId('answer-content')
        .filter({ hasText: 'Keep this incomplete answer' })
    ).toHaveCount(1)
  })
})
