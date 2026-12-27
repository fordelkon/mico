import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from '../fixtures/local-provider.fixture'
import { resizeToMinimum, selectTheme } from '../utils/appearance'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'
import { disableVerificationGate } from '../utils/provider'
import { selectWorkspace } from '../utils/workspace'

test('user reviews Git access when on Windows, then tool discovery leaves Git permission unchanged', async ({
  app
}, testInfo) => {
  test.skip(process.platform !== 'win32', 'Windows MXC settings')
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await selectTheme(page, 'Dark')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'More settings', exact: true }).click()
  await page.getByRole('button', { name: 'Git', exact: true }).click()
  await page.getByRole('button', { name: 'Review Git access' }).click()
  const access = page.getByRole('switch', { name: 'Read Git metadata' })
  await expect(access).toBeFocused()
  await expect(access).not.toBeChecked()
  await resizeToMinimum(app)
  await page.getByRole('button', { name: 'Tool installations' }).click()
  await expect(page.getByRole('button', { name: 'Rescan' })).toBeEnabled()
  await page.getByLabel('Windows tool folders').scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('local-environment.png') })
  await expect(access).not.toBeChecked()
})

test('user changes approval when drafting a chat, then access stays unchanged', async ({
  app
}, testInfo) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await selectTheme(page, 'Light')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Permissions', exact: true }).click()
  const modes = page.getByRole('group', { name: 'Default approval mode' })
  const turbo = modes.getByRole('button', { name: 'Turbo' })
  await turbo.click()
  await expect(turbo).toBeEnabled()
  await page.screenshot({ path: testInfo.outputPath('permissions-light.png') })
  await page.getByRole('button', { name: 'Back to chat', exact: true }).click()
  const permissions = page.getByRole('button', { name: /^Tool permissions:/ })
  await expect(permissions).toHaveAttribute('data-approval-mode', 'turbo')
  await selectTheme(page, 'Dark')
  await resizeToMinimum(app)
  await permissions.click()
  await expect(page.getByRole('menuitemradio', { name: 'Turbo' })).toHaveAttribute(
    'aria-checked',
    'true'
  )
  const request = page.getByRole('menuitemradio', { name: 'Request' })
  await expect(page.getByRole('menu').getByRole('status')).toContainText(
    /Network blocked|sandbox.*available/i
  )
  await request.focus()
  await page.screenshot({ path: testInfo.outputPath('permission-menu-dark.png') })
  await page.keyboard.press('Enter')
  await expect(permissions).toHaveAttribute('data-approval-mode', 'ask')
  await expect(permissions).toHaveAttribute('data-sandbox-mode', 'workspace-write')
})

test('user creates a manifest when Auto is active, then the session shows the model approval', async ({
  app,
  provider
}) => {
  const page = app.window
  await disableVerificationGate(page)
  await selectWorkspace(app)
  await page.getByRole('button', { name: /^Tool permissions:/ }).click()
  await page.getByRole('menuitemradio', { name: 'Auto', exact: true }).click()
  provider.enqueue({
    type: 'tool',
    name: 'Write',
    id: 'model-approval',
    input: { file_path: 'package.json', content: '{"name":"reviewed"}' }
  })
  provider.enqueue({ type: 'text', text: 'ALLOW' })
  provider.enqueue({ type: 'text', text: 'Created package.json.' })
  await sendUserMessage(page, 'Create package.json with the package name reviewed.')
  expect(await readFile(join(app.workspaceDir, 'package.json'), 'utf8')).toBe('{"name":"reviewed"}')
  await page.getByRole('button', { name: 'Session controls' }).click()
  const dialog = page.getByRole('dialog', { name: 'Session controls' })
  await dialog.getByRole('tab', { name: 'Permissions' }).click()
  await expect(dialog.getByText(/Write.*auto approved.*AI classifier/)).toBeVisible()
})

test('user denies then approves a write when reviewing operations, then only the approved file is created', async ({
  app,
  provider
}, testInfo) => {
  await disableVerificationGate(app.window)
  await selectWorkspace(app)
  provider.enqueue({
    type: 'tool',
    name: 'Write',
    id: 'denied-write',
    input: { file_path: 'denied.txt', content: 'not allowed' }
  })
  provider.enqueue({ type: 'text', text: 'The write was denied.' })
  await composer(app.window).fill('Create denied.txt.')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  const approval = app.window.getByRole('group', { name: 'Approval for Write', exact: true })
  await expect(approval).toBeVisible()
  await expect(approval.getByLabel('Proposed file content')).toHaveText('not allowed')
  await expect(readFile(join(app.workspaceDir, 'denied.txt'), 'utf8')).rejects.toThrow('ENOENT')
  await expect(approval.getByRole('button', { name: 'Deny', exact: true })).toBeVisible()
  await approval.screenshot({ path: testInfo.outputPath('write-approval.png') })
  expect(
    await app.window.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
  ).toBe(true)
  await approval.getByRole('button', { name: 'Deny', exact: true }).click()
  await waitForReply(app.window, assistantMessages(app.window).last())
  await expect(app.window.getByText('Not run · permission denied', { exact: true })).toBeVisible()
  await expect(app.window.getByText('Failed', { exact: true })).toHaveCount(0)
  await expect(readFile(join(app.workspaceDir, 'denied.txt'), 'utf8')).rejects.toThrow('ENOENT')

  provider.enqueue({
    type: 'tool',
    name: 'Write',
    id: 'approved-write',
    input: { file_path: 'approved.txt', content: 'approved bytes' }
  })
  provider.enqueue({ type: 'text', text: 'The approved file was created.' })
  await composer(app.window).fill('Create approved.txt.')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  const nextApproval = app.window
    .getByRole('group', { name: 'Approval for Write', exact: true })
    .last()
  await expect(nextApproval.getByLabel('Proposed file content')).toHaveText('approved bytes')
  await expect(nextApproval.getByRole('button', { name: 'Allow once', exact: true })).toBeVisible()
  await nextApproval.getByRole('button', { name: 'Allow once', exact: true }).focus()
  await app.window.keyboard.press('Enter')
  await waitForReply(app.window, assistantMessages(app.window).last())
  expect(await readFile(join(app.workspaceDir, 'approved.txt'), 'utf8')).toBe('approved bytes')
})

test('user stops a pending command when approval is required, then the command never runs', async ({
  app,
  provider
}, testInfo) => {
  await selectWorkspace(app)
  provider.enqueue({
    type: 'tool',
    name: 'Bash',
    id: 'cancelled-command',
    input: { command: 'echo changed > cancelled.txt' }
  })
  await composer(app.window).fill('Run the command.')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  const approval = app.window.getByRole('group', { name: 'Approval for Bash', exact: true })
  await expect(approval.getByLabel('Command')).toHaveText('echo changed > cancelled.txt')
  await expect(
    approval.getByText(/^Workspace · (.+ · Network blocked|No network isolation)$/)
  ).toBeVisible()
  await app.window.screenshot({ path: testInfo.outputPath('command-scope.png'), scale: 'css' })
  await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
  const sidebar = app.window.getByLabel('Sidebar', { exact: true })
  const marker = sidebar.getByRole('status', { name: /^Approval needed in / })
  await expect(marker).toBeVisible()
  await sidebar
    .getByRole('button')
    .filter({ has: app.window.getByRole('status', { name: /^Approval needed in / }) })
    .click()
  await expect(approval).toBeVisible()
  await app.window.getByRole('button', { name: 'Stop response' }).click()
  await expect(marker).toHaveCount(0)
  await expect(app.window.getByRole('button', { name: 'Allow once', exact: true })).toBeHidden()
  await expect(readFile(join(app.workspaceDir, 'cancelled.txt'), 'utf8')).rejects.toThrow('ENOENT')
})

test('user allows a session rule and edits a command when approving tools, then matching calls auto-approve and only edited command runs', async ({
  app,
  provider
}) => {
  await disableVerificationGate(app.window)
  await selectWorkspace(app)
  await mkdir(join(app.workspaceDir, 'scoped'), { recursive: true })

  provider.enqueue({
    type: 'tool',
    name: 'Write',
    id: 'scoped-write-1',
    input: { file_path: 'scoped/one.txt', content: 'first-file' }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Write',
    id: 'scoped-write-2',
    input: { file_path: 'scoped/two.txt', content: 'second-file' }
  })
  provider.enqueue({
    type: 'tool',
    name: 'Bash',
    id: 'editable-bash',
    input: {
      command: `node -e "require('node:fs').writeFileSync('original.txt','original-marker')"`
    }
  })
  provider.enqueue({ type: 'text', text: 'Session rule and edited command succeeded.' })

  await composer(app.window).fill('Create scoped files and run the command.')
  await app.window.getByRole('button', { name: 'Send message' }).click()

  // Approve first Write with a session rule scoped to scoped/.
  const writeApproval = app.window.getByRole('group', { name: 'Approval for Write', exact: true })
  await expect(writeApproval).toBeVisible()
  await expect(writeApproval.getByText('Allow file edits in scoped/')).toBeVisible()
  await writeApproval.getByRole('button', { name: 'Allow in session', exact: true }).click()

  // Second Write in scoped/ auto-approves; next prompt is immediately the Bash call.
  const bashApproval = app.window.getByRole('group', { name: 'Approval for Bash', exact: true })
  await expect(bashApproval).toBeVisible()
  await bashApproval.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = bashApproval.getByLabel('Edit command')
  await expect(editor).toBeVisible()
  await editor.fill(`node -e "require('node:fs').writeFileSync('edited.txt','edited-marker')"`)
  await bashApproval.getByRole('button', { name: 'Apply & allow', exact: true }).click()

  await waitForReply(app.window, assistantMessages(app.window).last())

  expect(await readFile(join(app.workspaceDir, 'scoped/one.txt'), 'utf8')).toBe('first-file')
  expect(await readFile(join(app.workspaceDir, 'scoped/two.txt'), 'utf8')).toBe('second-file')
  expect(await readFile(join(app.workspaceDir, 'edited.txt'), 'utf8')).toBe('edited-marker')
  await expect(readFile(join(app.workspaceDir, 'original.txt'), 'utf8')).rejects.toThrow('ENOENT')

  await app.window.getByRole('button', { name: 'Settings', exact: true }).click()
  await app.window.getByRole('button', { name: 'Permissions', exact: true }).click()
  await app.window.getByRole('button', { name: 'Revoke grant for scoped', exact: true }).click()
  await expect(app.window.getByText('No active approval grants.')).toBeVisible()
})
