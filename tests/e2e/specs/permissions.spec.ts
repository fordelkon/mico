import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from '../fixtures/local-provider.fixture'
import { selectTheme } from '../utils/appearance'
import { assistantMessages, composer, waitForReply } from '../utils/chat'
import { selectWorkspace } from '../utils/workspace'

test('user denies then approves a write when reviewing operations, then only the approved file is created', async ({
  app,
  provider
}, testInfo) => {
  // The scenario spans two turns, an approval roundtrip, and a theme switch;
  // the default timeout only fits the shorter scenarios.
  test.slow()
  await app.window.emulateMedia({ reducedMotion: 'reduce' })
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
  await app.electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1000, 800)
  )
  await app.window.screenshot({ path: testInfo.outputPath('permission-pending.png') })
  await selectTheme(app.window, 'Dark')
  await app.window.evaluate(() =>
    // Wait only for time-based animations: scroll-driven ones (animation-timeline:
    // scroll()) finish solely when their scroll range completes, so their
    // `finished` promise stays pending while the list rests above the bottom.
    Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.timeline === document.timeline &&
            animation.effect?.getComputedTiming().iterations !== Infinity
        )
        .map((animation) => animation.finished.catch(() => undefined))
    )
  )
  await expect(approval.getByRole('button', { name: 'Deny', exact: true })).toBeVisible()
  await app.window.screenshot({ path: testInfo.outputPath('permission-pending-dark.png') })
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
  await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
  const sidebar = app.window.getByLabel('Sidebar', { exact: true })
  const marker = sidebar.getByRole('status', { name: /^Approval needed in / })
  await expect(marker).toBeVisible()
  await app.window.screenshot({ path: testInfo.outputPath('approval-background.png') })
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
