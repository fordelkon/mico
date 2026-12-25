import { expect, test } from '../fixtures/local-provider.fixture'
import { selectTheme } from '../utils/appearance'
import { assistantMessages, composer, sendUserMessage } from '../utils/chat'

test.describe('Conversation management', () => {
  test('user runs a research goal when using dark mode, then the report appears in the conversation after verification', async ({
    app,
    provider
  }, testInfo) => {
    const page = app.window
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await selectTheme(page, 'Dark')
    provider.enqueue({ type: 'text', text: 'Ready to research.' })
    await sendUserMessage(page, 'Start here.')
    await page.getByRole('button', { name: 'Session controls' }).click()
    const dialog = page.getByRole('dialog', { name: 'Session controls' })
    await dialog.getByRole('tab', { name: 'Goals' }).click()
    await dialog.getByLabel('Research prompt').fill('Summarize the workspace.')
    await dialog.getByLabel('Required report text').fill('Result')
    await dialog.getByRole('button', { name: 'Save goal' }).click()
    await expect(dialog.getByRole('button', { name: 'Run once' })).toBeVisible()
    expect(provider.requests).toHaveLength(1)
    await page.screenshot({ path: testInfo.outputPath('research-goal.png') })
    provider.enqueue({ type: 'text', text: 'Result from the workspace.' })
    await dialog.getByRole('button', { name: 'Run once' }).click()
    await expect(dialog.getByText(/completed.*1 of/)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(assistantMessages(page).last()).toContainText('Result from the workspace.')
    expect(provider.requests).toHaveLength(2)
  })
  test('user switches branches when a fork has new replies, then the main transcript and drafts stay separate', async ({
    app,
    provider
  }) => {
    const page = app.window
    provider.enqueue({ type: 'text', text: 'Shared answer.' })
    await sendUserMessage(page, 'Start a conversation.')
    await composer(page).fill('Pending on main')
    const controls = page.getByRole('button', { name: 'Session controls' })
    const dialog = page.getByRole('dialog', { name: 'Session controls' })
    await controls.click()
    await dialog.getByLabel('Branch name').fill('Experiment')
    await dialog.getByRole('button', { name: 'Create branch' }).click()
    await expect(dialog).toBeHidden()
    await expect(composer(page)).toHaveValue('')
    provider.enqueue({ type: 'text', text: 'Only on the fork.' })
    await sendUserMessage(page, 'Work on the fork.')
    await controls.click()
    await dialog.getByRole('tab', { name: 'Plan' }).click()
    await dialog.getByLabel('Constraint', { exact: true }).fill('Keep changes local.')
    await dialog.getByRole('button', { name: 'Add constraint' }).click()
    await expect(dialog.getByText('Keep changes local.')).toBeVisible()
    await dialog.getByRole('tab', { name: 'Branches' }).click()
    await dialog.getByRole('button', { name: 'Switch', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(assistantMessages(page)).toHaveCount(1)
    await expect(composer(page)).toHaveValue('Pending on main')
    provider.enqueue({ type: 'text', text: 'Only on main.' })
    await sendUserMessage(page, 'Continue on main.')
    expect(JSON.stringify(provider.requests.at(-1))).not.toContain('Work on the fork.')
    await controls.click()
    await dialog.getByRole('tab', { name: 'Plan' }).click()
    await expect(dialog.getByText('Keep changes local.')).toHaveCount(0)
  })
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
