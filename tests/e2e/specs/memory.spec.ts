import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, waitForReply } from '../utils/chat'
import { selectWorkspace } from '../utils/workspace'

test('user checks the source of an approved project memory when reviewing it, then the original request is available on demand', async ({
  app,
  provider
}, testInfo) => {
  const page = app.window
  await selectWorkspace(app)
  const quote = 'Use pnpm for this workspace.'
  const request = `Please remember my build preference. ${quote}`
  provider.enqueue({
    type: 'tool',
    name: 'RememberMemory',
    id: 'remember-package-manager',
    input: {
      key: 'package-manager',
      scope: 'project',
      category: 'project',
      summary: 'Package manager preference',
      content: 'This workspace uses pnpm.',
      sourceQuote: quote
    }
  })
  provider.enqueue({ type: 'text', text: 'Saved your package manager preference.' })
  await composer(page).fill(request)
  await page.getByRole('button', { name: 'Send message' }).click()
  const approval = page.getByRole('group', { name: 'Approval for RememberMemory', exact: true })
  await expect(approval).toContainText(quote)
  await approval.getByRole('button', { name: 'Allow once', exact: true }).click()
  await waitForReply(page, assistantMessages(page).last())
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Memory', exact: true }).click()
  await page.getByRole('button', { name: 'Edit Package manager preference' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit memory' })
  const source = dialog.getByRole('region', { name: 'Saved source' })
  const excerpt = source.getByText(request, { exact: true })
  await expect(excerpt).toHaveCount(0)
  await expect(source).not.toContainText('Last marked verified')
  await source.getByRole('button', { name: 'View original message' }).click()
  await expect(excerpt).toBeVisible()
  await expect(source).toContainText('The saved quote appears in this message.')
  await excerpt.scrollIntoViewIfNeeded()
  const screenshotPath = testInfo.outputPath('memory-source.png')
  await page.screenshot({ path: screenshotPath })
  await testInfo.attach('memory-source', { path: screenshotPath })
  await source.getByRole('button', { name: 'Hide original message' }).click()
  await expect(excerpt).toHaveCount(0)
})
