import { basename } from 'node:path'

import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, sendUserMessage } from '../utils/chat'
import { stubWorkspaceChooser } from '../utils/workspace'

test('user holds the platform shortcut when switching chats, then hints and saved drafts follow selection', async ({
  app,
  provider
}) => {
  await app.window.emulateMedia({ reducedMotion: 'reduce' })
  const sidebar = app.window.getByLabel('Sidebar', { exact: true })
  const renameRow = async (currentTitle: string, newTitle: string): Promise<void> => {
    const row = sidebar.locator('.conversation-row').filter({ hasText: currentTitle })
    await row.hover()
    await row.getByRole('button', { name: 'More actions' }).click()
    await app.window.getByRole('menuitem', { name: 'Rename', exact: true }).click()
    await app.window.getByLabel('Conversation title').fill(newTitle)
    await app.window.getByLabel('Conversation title').press('Enter')
  }

  provider.enqueue({ type: 'text', text: 'First saved answer.' })
  await sendUserMessage(app.window, 'First conversation')
  await renameRow('E2E conversation', 'Alpha chat')
  await composer(app.window).fill('Alpha follow-up')
  await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
  provider.enqueue({ type: 'text', text: 'Second saved answer.' })
  await sendUserMessage(app.window, 'Second conversation')
  await renameRow('E2E conversation', 'Beta chat')
  await composer(app.window).fill('Beta follow-up')

  const modifier = process.platform === 'win32' ? 'Alt' : 'Meta'
  const hint = process.platform === 'win32' ? 'Alt' : '⌘'
  const alphaHint = sidebar
    .locator('.conversation-row')
    .filter({ hasText: 'Alpha chat' })
    .locator('.conversation-row__shortcut')
  const betaHint = sidebar
    .locator('.conversation-row')
    .filter({ hasText: 'Beta chat' })
    .locator('.conversation-row__shortcut')
  await app.window.keyboard.down(modifier)
  await expect(alphaHint).toHaveText(new RegExp(`^${hint} [1-9]$`))
  await expect(betaHint).toHaveText(new RegExp(`^${hint} [1-9]$`))
  const alphaDigit = (await alphaHint.innerText()).trim().split(' ').at(-1)
  const betaDigit = (await betaHint.innerText()).trim().split(' ').at(-1)
  await app.window.keyboard.press(`${alphaDigit}`)
  await expect(composer(app.window)).toHaveValue('Alpha follow-up')
  await expect(assistantMessages(app.window).getByTestId('answer-content').last()).toContainText(
    'First saved answer.'
  )
  await app.window.keyboard.up(modifier)
  await expect(sidebar.getByText(`${hint} ${alphaDigit}`, { exact: true })).toHaveCount(0)
  await app.window.keyboard.press(`${modifier}+${betaDigit}`)
  await expect(composer(app.window)).toHaveValue('Beta follow-up')
  await expect(assistantMessages(app.window).getByTestId('answer-content').last()).toContainText(
    'Second saved answer.'
  )
})

test('user opens a chat from settings search when a workspace is renamed, then navigation shows its new name', async ({
  app,
  provider
}) => {
  provider.enqueue({ type: 'text', text: 'Saved in the default workspace.' })
  await sendUserMessage(app.window, 'Save this conversation')
  await expect(
    app.window.getByRole('button', { name: 'E2E conversation', exact: true })
  ).toBeVisible()

  await app.window.getByRole('button', { name: 'Settings', exact: true }).click()
  await app.window.getByRole('button', { name: 'Workspaces', exact: true }).click()
  await app.window.getByRole('button', { name: 'Rename Default', exact: true }).click()
  await app.window.getByRole('textbox', { name: 'Workspace name' }).fill('Renamed workspace')
  await app.window.getByRole('textbox', { name: 'Workspace name' }).press('Enter')
  await expect(
    app.window.getByRole('heading', { name: 'Renamed workspace', exact: true })
  ).toBeVisible()

  await app.window.getByRole('button', { name: 'Search chats', exact: true }).click()
  await app.window.getByRole('combobox').fill('E2E conversation')
  await app.window.getByRole('combobox').press('Enter')

  await expect(
    app.window.getByRole('button', { name: 'Toggle Renamed workspace conversations', exact: true })
  ).toBeVisible()
  await expect(
    app.window.getByRole('button', { name: 'E2E conversation', exact: true })
  ).toBeVisible()
  await expect(app.window.locator('.chat-composer')).toBeVisible()
  await expect(
    app.window.getByRole('button', { name: /^Workspace: Renamed workspace/ })
  ).toBeVisible()
})

test('user selects a sidebar project when leaving a conversation, then its empty draft and history stay in sync', async ({
  app,
  provider
}) => {
  await app.window.emulateMedia({ reducedMotion: 'reduce' })
  const projectName = basename(app.workspaceDir)
  await stubWorkspaceChooser(app)
  await app.window.getByRole('button', { name: 'Settings', exact: true }).click()
  await app.window.getByRole('button', { name: 'Workspaces', exact: true }).click()
  await app.window.getByRole('button', { name: 'Add workspace', exact: true }).click()
  await expect(app.window.getByRole('heading', { name: projectName, exact: true })).toBeVisible()
  await app.window.getByRole('button', { name: 'Back to chat', exact: true }).click()

  const sidebar = app.window.getByLabel('Sidebar', { exact: true })
  await composer(app.window).fill('Keep the new-chat draft')
  await sidebar.getByRole('button', { name: `New chat in ${projectName}`, exact: true }).click()
  await expect(app.window.getByLabel('Empty conversation', { exact: true })).toBeVisible()
  await expect(
    app.window.getByRole('button', {
      name: `Workspace: ${projectName} (${app.workspaceDir})`,
      exact: true
    })
  ).toBeVisible()
  await expect(composer(app.window)).toHaveValue('Keep the new-chat draft')
  await expect(composer(app.window)).toBeFocused()
  await expect(sidebar.locator('.conversation-row')).toHaveCount(0)

  provider.enqueue({ type: 'text', text: 'Answer saved in the selected project.' })
  await sendUserMessage(app.window, 'A project conversation')
  const row = sidebar.locator('.conversation-row').first()
  await expect(row.locator('.conversation-row__title')).toHaveText('E2E conversation')
  await expect(row.locator('.conversation-row__actions')).toHaveCSS('pointer-events', 'auto')
  await row.getByRole('button', { name: 'More actions' }).click()
  await app.window.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await app.window.getByLabel('Conversation title').fill('Project conversation')
  await app.window.getByLabel('Conversation title').press('Enter')
  await expect(
    sidebar.getByRole('button', { name: 'Project conversation', exact: true })
  ).toBeVisible()
  await composer(app.window).fill('Session follow-up draft')

  // Starting a new chat in the same project leaves its session intact and restores the new-chat surface.
  await sidebar.getByRole('button', { name: `New chat in ${projectName}`, exact: true }).click()
  await expect(app.window.getByLabel('Empty conversation', { exact: true })).toBeVisible()
  await expect(composer(app.window)).toHaveValue('')
  await expect(app.window.getByRole('region', { name: 'Messages', exact: true })).toHaveCount(0)
  await composer(app.window).fill('Project landing draft')
  await sidebar.getByRole('button', { name: 'New chat in Default', exact: true }).click()
  await expect(app.window.getByRole('button', { name: /^Workspace: Default/ })).toBeVisible()
  await expect(composer(app.window)).toHaveValue('Project landing draft')
  await sidebar.getByRole('button', { name: `New chat in ${projectName}`, exact: true }).click()
  await expect(
    app.window.getByRole('button', {
      name: `Workspace: ${projectName} (${app.workspaceDir})`,
      exact: true
    })
  ).toBeVisible()

  // Disclosure only changes history visibility; clicking a saved session opens its own identity.
  const disclosure = sidebar.getByRole('button', {
    name: `Toggle ${projectName} conversations`,
    exact: true
  })
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true')
  await disclosure.click()
  await expect(
    sidebar.getByRole('button', { name: 'Project conversation', exact: true })
  ).toBeHidden()
  await expect(composer(app.window)).toHaveValue('Project landing draft')
  await disclosure.click()
  await sidebar.getByRole('button', { name: 'Project conversation', exact: true }).click()
  await expect(app.window.getByLabel('Empty conversation', { exact: true })).toHaveCount(0)
  await expect(assistantMessages(app.window).getByTestId('answer-content').last()).toContainText(
    'Answer saved in the selected project.'
  )
  await expect(composer(app.window)).toHaveValue('Session follow-up draft')

  await app.relaunch()
  await app.window
    .getByRole('button', { name: `Toggle ${projectName} conversations`, exact: true })
    .click()
  await app.window.getByRole('button', { name: 'Project conversation', exact: true }).click()
  await expect(assistantMessages(app.window).getByTestId('answer-content').last()).toContainText(
    'Answer saved in the selected project.'
  )
  const headerProject = app.window
    .getByRole('group', { name: 'Conversation workspace', exact: true })
    .getByRole('button', { name: `Workspace: ${projectName} (${app.workspaceDir})`, exact: true })
  await expect(headerProject).toBeVisible()
  await expect(headerProject).not.toHaveAttribute('title')
  await headerProject.focus()
  await headerProject.hover()
  await expect(app.window.getByRole('tooltip')).toHaveCount(0)
  await headerProject.click()
  await expect(app.window.getByLabel('Empty conversation', { exact: true })).toBeVisible()
  await expect(
    app.window.getByRole('button', {
      name: `Workspace: ${projectName} (${app.workspaceDir})`,
      exact: true
    })
  ).toBeVisible()
  await expect(composer(app.window)).toBeFocused()
})
