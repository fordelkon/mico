import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'
import { selectWorkspace } from '../utils/workspace'

test('user reviews parallel research, handoff, and a read chain when restarting, then findings and filtered output persist', async ({
  app,
  provider
}) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await selectWorkspace(app)
  await writeFile(join(app.workspaceDir, 'manifest.txt'), 'Internal manifest\nreport.txt')
  await writeFile(join(app.workspaceDir, 'report.txt'), 'Public result\nFiltered line')

  provider.enqueue({
    type: 'tool',
    name: 'DelegateResearch',
    id: 'investigate',
    input: { tasks: ['Trace session loading', 'Check restart coverage'] }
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
  await report.received
  const research = page.getByRole('button', { name: /Parallel research 1 running, 1 failed/ })
  await research.focus()
  await page.keyboard.press('Enter')
  const tasks = page.getByRole('region', { name: 'Research tasks' })
  await expect(tasks.getByRole('listitem')).toHaveCount(2)
  await expect(tasks.getByText('Running', { exact: true })).toBeVisible()
  await expect(tasks.getByText('Failed', { exact: true })).toBeVisible()
  report.finish()
  await waitForReply(page, assistantMessages(page).last())
  await expect(tasks).toContainText('Session loading starts in sessions.ts.')
  await expect(tasks).toContainText('could not complete the provider request')
  const showReport = tasks.getByRole('button', { name: /Show full report/ })
  await showReport.focus()
  await page.keyboard.press('Space')
  await expect(tasks).toContainText('index.ts')
  expect(await tasks.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true)
  await page.keyboard.press('Space')
  await expect(showReport).toHaveAttribute('aria-expanded', 'false')
  await page.getByRole('button', { name: /^Save handoff / }).click()
  await expect(page.getByRole('list', { name: 'Blockers' })).toContainText(
    'One research request failed'
  )

  provider.enqueue({
    type: 'tool',
    name: 'RunToolProgram',
    id: 'read-sequence',
    input: {
      steps: [
        { tool: 'Read', input: { file_path: 'manifest.txt' }, select: { skip: 1, take: 1 } },
        { tool: 'Read', input: { file_path: { from_step: 1 } }, select: { contains: 'Public' } }
      ]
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

  await app.window.getByRole('button', { name: /Parallel research 1 completed, 1 failed/ }).click()
  const restored = app.window.getByRole('region', { name: 'Research tasks' })
  await expect(restored).toContainText('Session loading starts in sessions.ts.')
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

  await app.window.getByRole('button', { name: /^Read sequence 2 steps/ }).click()
  const sequence = app.window.getByRole('region', { name: 'Read sequence' })
  await expect(sequence.getByRole('listitem')).toHaveCount(2)
  await expect(sequence).toContainText('manifest.txt')
  await expect(sequence).toContainText('From step 1')
  await expect(sequence).toContainText('Public result')
  await expect(sequence).not.toContainText(/Internal manifest|Filtered line/)
})
