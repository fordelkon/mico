import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '../fixtures/local-provider.fixture'
import { selectTheme } from '../utils/appearance'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'
import { selectWorkspace } from '../utils/workspace'

test('user reviews parallel research, handoff, and a read chain when restarting, then findings and filtered output persist', async ({
  app,
  provider
}, testInfo) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await selectTheme(page, 'Light')
  await selectWorkspace(app)
  await writeFile(join(app.workspaceDir, 'manifest.txt'), 'Internal manifest\nreport.txt')
  await writeFile(join(app.workspaceDir, 'report.txt'), 'Public result\nFiltered line')

  provider.enqueue({
    type: 'tool',
    name: 'SpawnAgent',
    id: 'investigate',
    input: {
      agents: [
        { role: 'explorer', contextMode: 'isolated', task: 'Trace session loading' },
        { role: 'explorer', contextMode: 'isolated', task: 'Check restart coverage' }
      ]
    }
  })
  // Hold one worker so the other can finish before the parent resumes.
  const report = provider.enqueue({
    type: 'text',
    text: `Session loading starts in sessions.ts.\n${'long-path/'.repeat(90)}index.ts`,
    hold: true
  })
  provider.enqueue({ type: 'error', status: 401 })
  provider.enqueue({
    type: 'tool',
    name: 'RecordTaskProgress',
    id: 'handoff',
    input: {
      goal: 'Review session restoration',
      completed: ['Located the session entry point'],
      next: ['Review restart tests'],
      blockers: ['One research request failed']
    }
  })
  provider.enqueue({ type: 'text', text: 'Saved the findings for the next review.' })
  await composer(page).fill('Review session restoration and record a handoff.')
  await page.getByRole('button', { name: 'Send message' }).click()
  const tasks = page.getByRole('region', { name: 'Spawn agent subagent activity', exact: true })
  try {
    await report.received
    await expect.poll(() => provider.requests.length).toBe(3)
    await expect(tasks.getByText('Explorer', { exact: true })).toHaveCount(2)
    await expect(tasks.getByText('Running', { exact: true }).first()).toBeVisible()
    await expect(tasks.getByText('Failed', { exact: true })).toBeVisible()
  } finally {
    report.finish()
  }
  await waitForReply(page, assistantMessages(page).last())
  await expect(tasks).toContainText('Session loading starts in sessions.ts.')
  await expect(tasks.getByText('Failed', { exact: true })).toBeVisible()
  await expect(tasks.getByText('Completed', { exact: true })).toBeVisible()
  await expect(tasks.getByRole('button', { name: 'Inspect' })).toHaveCount(2)
  const toggleReport = tasks.getByRole('button', { name: /^Report for / }).first()
  await toggleReport.focus()
  await page.keyboard.press('Enter')
  const expanded = tasks.getByRole('region', { name: /^Report for / })
  await expect(expanded).toContainText('index.ts')
  expect(await expanded.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('agent-report.png'), scale: 'css' })
  await toggleReport.press('Enter')
  await expect(expanded).toBeHidden()
  const inspect = tasks.getByRole('button', { name: 'Inspect' }).first()
  await inspect.focus()
  await page.keyboard.press('Enter')
  const inspector = page.getByRole('complementary', { name: 'Workspace inspector' })
  const conversation = inspector.getByRole('region', { name: 'Agent conversation' })
  const permissions = inspector.getByRole('group', { name: 'Agent permissions' })
  await expect(permissions).toContainText('Shared workspace · Read-only')
  expect(await permissions.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true)
  await expect(conversation).toContainText('Session loading starts in sessions.ts.')
  await expect(conversation).toContainText('index.ts')
  expect(await conversation.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('agent-conversation.png'), scale: 'css' })
  expect(await tasks.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(inspector).toBeHidden()
  await page.getByRole('button', { name: /^Save handoff / }).click()
  await expect(page.getByRole('list', { name: 'Blockers' })).toContainText(
    'One research request failed'
  )

  provider.enqueue({
    type: 'tool',
    name: 'RunCode',
    id: 'read-sequence',
    input: {
      code: `
        const manifest = await tools.read({ file_path: 'manifest.txt' });
        const path = manifest.content.split('\\n')[1];
        const report = await tools.read({ file_path: path });
        return report.content.split('\\n')[0];
      `
    }
  })
  provider.enqueue({ type: 'text', text: 'Read the report.' })
  await sendUserMessage(page, 'Follow the manifest to the public report.')

  await app.relaunch()
  await app.window.emulateMedia({ reducedMotion: 'reduce' })
  const sidebar = app.window.getByLabel('Sidebar', { exact: true })
  const toggle = sidebar.getByRole('button', { name: 'Toggle project conversations' })
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await sidebar.getByRole('button', { name: 'E2E conversation', exact: true }).click()

  const restored = app.window.getByRole('region', {
    name: 'Spawn agent subagent activity',
    exact: true
  })
  await expect(restored.getByText('Completed', { exact: true })).toBeVisible()
  await expect(restored.getByText('Failed', { exact: true })).toBeVisible()
  await expect(restored).toContainText('Session loading starts in sessions.ts.')
  await selectTheme(app.window, 'Dark')
  await app.electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win.isMaximized()) win.unmaximize()
    win.setSize(1000, 760)
  })
  await restored
    .getByRole('button', { name: /^Report for / })
    .first()
    .click()
  await expect(restored.getByRole('region', { name: /^Report for / })).toContainText('index.ts')
  expect(await restored.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true)
  await app.window.screenshot({ path: testInfo.outputPath('agent-report-dark.png'), scale: 'css' })
  await restored
    .getByRole('button', { name: /^Report for / })
    .first()
    .click()
  await app.window.getByRole('button', { name: /^Save handoff / }).click()
  const handoff = app.window.getByRole('region', { name: 'Task progress' })
  await expect(handoff.getByRole('list', { name: 'Next steps' })).toContainText(
    'Review restart tests'
  )
  expect(await handoff.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true)
  await app.window.getByRole('button', { name: /^Save handoff / }).click()
  const planButton = app.window.getByRole('button', { name: /^Plan/ })
  await planButton.click()
  const panel = app.window.getByRole('complementary', { name: 'Workspace inspector' })
  await expect(panel.getByRole('list', { name: 'Blockers' })).toContainText(
    'One research request failed'
  )
  await expect(panel.getByRole('list', { name: 'Next steps' })).toContainText(
    'Review restart tests'
  )
  await expect(panel).toHaveCSS('animation-name', 'none')
  await expect(panel).toHaveCSS('opacity', '1')
  await app.window.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(planButton).toBeFocused()

  await app.window.getByRole('button', { name: /^Code Mode 2 calls/ }).click()
  const sequence = app.window.getByRole('region', { name: 'Code Mode execution' })
  await sequence.getByRole('button', { name: /^Program code/ }).click()
  await expect(sequence).toContainText('manifest.txt')
  await expect(sequence).toContainText('manifest.content')
  await expect(sequence).toContainText('file_path: path')
  const output = sequence.getByRole('log', { name: 'Code Mode output' })
  await expect(output).toContainText('Public result')
  await expect(output).not.toContainText(/Internal manifest|Filtered line/)
})
