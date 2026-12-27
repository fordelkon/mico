import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '../fixtures/local-provider.fixture'
import { resizeToMinimum, selectTheme } from '../utils/appearance'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'
import { openProjectConversation, selectWorkspace } from '../utils/workspace'

test('user reopens a delegated report when it exceeds the inline limit, then the saved text remains readable', async ({
  app,
  provider
}) => {
  await selectWorkspace(app)
  provider.enqueue({
    type: 'tool',
    name: 'SpawnAgent',
    id: 'long-report',
    input: { task: 'Review the import path', role: 'explorer' }
  })
  const lastLine = 'Final finding: the import is reversible.'
  provider.enqueue({
    type: 'text',
    text: `Review notes\n${'The input passes validation.\n'.repeat(320)}${lastLine}`
  })
  provider.enqueue({ type: 'text', text: 'Review completed.' })
  await sendUserMessage(app.window, 'Delegate the import review.')
  await app.relaunch()
  await openProjectConversation(app.window)
  const card = app.window.getByRole('region', { name: 'Spawn agent subagent activity' })
  await expect(card.getByText('Completed', { exact: true })).toBeVisible()
  await card.getByRole('button', { name: 'Inspect' }).click()
  const report = app.window.getByRole('region', { name: 'Saved full report' })
  await report.getByRole('button', { name: 'Load full output' }).click()
  await expect(report).toContainText(lastLine)
})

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
  // Hold one worker and the parent's independent work while its sibling fails.
  const report = provider.enqueue(
    {
      type: 'text',
      text: `Session loading starts in sessions.ts.\n${'long-path/'.repeat(90)}index.ts`,
      hold: true
    },
    'MessageParent'
  )
  provider.enqueue({ type: 'error', status: 401 }, 'MessageParent')
  const handoffRequest = provider.enqueue(
    {
      type: 'tool',
      name: 'RecordTaskProgress',
      id: 'handoff',
      holdArguments: true,
      input: {
        goal: 'Review session restoration',
        completed: ['Located the session entry point'],
        next: ['Review restart tests'],
        blockers: ['One research request failed']
      }
    },
    'SpawnAgent'
  )
  provider.enqueue({ type: 'text', text: 'Saved the findings for the next review.' })
  await composer(page).fill('Review session restoration and record a handoff.')
  await page.getByRole('button', { name: 'Send message' }).click()
  const tasks = page.getByRole('region', { name: 'Spawn agent subagent activity', exact: true })
  try {
    await report.received
    await expect.poll(() => provider.requests.length).toBe(4)
    await expect(tasks.getByText('Explorer', { exact: true })).toHaveCount(2)
    await expect(tasks.getByText('Running', { exact: true }).first()).toBeVisible()
    await expect(tasks.getByText('Failed', { exact: true })).toBeVisible()
    const progress = tasks.getByRole('status', { name: 'Batch progress' })
    await expect(progress).toContainText('1 running')
    await expect(progress).toContainText('1 failed')
  } finally {
    report.finish()
  }
  try {
    await expect(tasks.getByText('Completed', { exact: true })).toBeVisible()
  } finally {
    handoffRequest.finishArguments()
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
  const followUp = inspector.getByRole('textbox', { name: 'Resume agent with follow-up' })
  await followUp.fill('Check the restart path')
  const sideWidth = await inspector.evaluate((panel) => panel.clientWidth)
  await inspector.getByRole('button', { name: 'Expand agent chat' }).press('Enter')
  await expect(composer(page)).toBeHidden()
  await expect
    .poll(() => inspector.evaluate((panel) => panel.clientWidth))
    .toBeGreaterThan(sideWidth)
  await expect(followUp).toHaveValue('Check the restart path')
  await expect(conversation).toContainText('index.ts')
  await page.screenshot({ path: testInfo.outputPath('agent-chat-expanded.png'), scale: 'css' })
  await inspector.getByRole('button', { name: 'Restore side-by-side chat' }).press('Enter')
  await expect(composer(page)).toBeVisible()
  await expect(followUp).toHaveValue('Check the restart path')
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
  await openProjectConversation(app.window)

  const restored = app.window.getByRole('region', {
    name: 'Spawn agent subagent activity',
    exact: true
  })
  await expect(restored.getByText('Completed', { exact: true })).toBeVisible()
  await expect(restored.getByRole('status', { name: 'Batch progress' })).toContainText(
    '1 completed'
  )
  await expect(restored.getByText('Failed', { exact: true })).toBeVisible()
  await expect(restored).toContainText('Session loading starts in sessions.ts.')
  await selectTheme(app.window, 'Dark')
  await resizeToMinimum(app)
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
  await restored.getByRole('button', { name: 'Inspect' }).first().click()
  const savedAgent = app.window.getByRole('complementary', { name: 'Workspace inspector' })
  await expect(savedAgent).toContainText('Send a message in the main chat to reconnect agents')
  await expect(
    savedAgent.getByRole('textbox', { name: 'Resume agent with follow-up' })
  ).toBeDisabled()
  await app.window.screenshot({ path: testInfo.outputPath('agent-chat-dark.png'), scale: 'css' })
  await savedAgent.getByRole('button', { name: 'Main chat' }).press('Enter')
  await expect(savedAgent).toBeHidden()
  await expect(composer(app.window)).toBeVisible()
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
