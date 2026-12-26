import { expect, type Page } from '@playwright/test'
import type { TestApp } from '../fixtures/electron.fixture'

/** Select the real fixture workspace at the native folder-chooser boundary. */
export async function stubWorkspaceChooser(app: TestApp): Promise<void> {
  await app.electronApp.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, app.workspaceDir)
}

/**
 * Register the temporary workspace through the sidebar switcher. Only the
 * native folder chooser is stubbed; selection, registration, and filesystem
 * access remain real.
 */
export async function selectWorkspace(app: TestApp): Promise<void> {
  await stubWorkspaceChooser(app)
  await app.window.getByRole('button', { name: /^Workspace:|^Choose workspace$/ }).click()
  await app.window.getByRole('button', { name: 'Add workspace', exact: true }).click()
  await expect(app.window.getByRole('textbox', { name: 'Search workspaces' })).toBeHidden()
}

/** Locate the fixture conversation in its project group on the newly launched page. */
export async function openProjectConversation(page: Page): Promise<void> {
  const project = page
    .getByLabel('Sidebar', { exact: true })
    .getByRole('region', { name: 'project', exact: true })
  const toggle = project.getByRole('button', { name: 'Toggle project conversations', exact: true })
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await project.getByRole('button', { name: 'E2E conversation', exact: true }).click()
}
