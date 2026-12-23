import { expect, test } from '../fixtures/local-provider.fixture'
import { sendUserMessage } from '../utils/chat'

test.describe('Conversation management', () => {
  test('user renames and deletes conversations when managing the sidebar, then both changes survive restart', async ({
    app,
    provider
  }) => {
    provider.enqueue({ type: 'text', text: 'A complete persisted answer.' })
    await sendUserMessage(app.window, 'Reply with the single word: OK.')

    await expect(app.window.locator('.conversation-row__title')).toHaveText('E2E conversation')
    const firstRow = app.window.locator('.conversation-row').first()
    await expect(firstRow).toBeVisible()
    await firstRow.hover()
    await firstRow.getByRole('button', { name: 'More actions' }).click()
    await app.window.getByRole('menuitem', { name: 'Rename' }).click()

    const titleInput = app.window.getByLabel('Conversation title')
    await titleInput.fill('Renamed conversation')
    await titleInput.press('Enter')
    await expect(app.window.getByRole('button', { name: 'Renamed conversation' })).toBeVisible()

    // Create a second conversation to delete so one restart verifies both mutations.
    await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
    provider.enqueue({ type: 'text', text: 'A conversation to delete.' })
    await sendUserMessage(app.window, 'Delete this conversation')
    await expect(app.window.locator('.conversation-row__title')).toHaveCount(2)
    await expect(
      app.window
        .getByLabel('Sidebar', { exact: true })
        .getByRole('button', { name: 'E2E conversation', exact: true })
    ).toBeVisible()

    const rowToDelete = app.window.locator('.conversation-row').filter({
      has: app.window.getByRole('button', { name: 'E2E conversation', exact: true })
    })
    await rowToDelete.hover()
    await rowToDelete.getByRole('button', { name: 'More actions' }).click()
    await app.window.getByRole('menuitem', { name: 'Delete' }).click()
    await app.window.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()

    // Role locators briefly exclude the background while the alert dialog closes.
    // Wait for actual row removal, which follows the completed delete IPC call.
    await expect(app.window.locator('.conversation-row')).toHaveCount(1)

    await app.relaunch()
    await expect(
      app.window
        .getByLabel('Sidebar', { exact: true })
        .getByRole('button', { name: 'Renamed conversation', exact: true })
    ).toBeVisible()
    await expect(
      app.window.getByRole('button', { name: 'E2E conversation', exact: true })
    ).toHaveCount(0)
    await expect(app.window.locator('.conversation-row')).toHaveCount(1)
  })
})
