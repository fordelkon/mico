import { expect, test } from '../fixtures/local-provider.fixture'
import { sendUserMessage } from '../utils/chat'

// Explicitly exercise the full Settings UI provider setup flow here.
test.use({ providerSetup: 'ui' })

test('user configures model limits, chat settings, and dark theme when restarting, then saved choices apply to chat', async ({
  app,
  provider
}) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()

  await page.getByRole('button', { name: 'General', exact: true }).click()
  await page.getByRole('button', { name: 'Title generation model', exact: true }).click()
  await page.getByRole('menuitemradio', { name: /E2E Local/ }).click()
  await page.getByRole('button', { name: 'Title thinking depth' }).click()
  await page.getByRole('menuitemradio', { name: 'Low' }).click()
  await expect(page.getByRole('button', { name: 'Title thinking depth' })).toHaveText('Low')
  provider.enqueue({ type: 'text', text: 'OK' })
  await page.getByRole('button', { name: 'Test title generation model' }).click()
  await expect(page.getByText(/^Ready$/)).toBeVisible()

  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByRole('button', { name: 'Edit limits' }).click()
  const limitsDialog = page.getByRole('dialog', { name: 'Edit model' })
  await limitsDialog.getByRole('button', { name: 'Context window 200K' }).click()
  await expect(limitsDialog.getByLabel('Context window', { exact: true })).toHaveValue('200000')
  await limitsDialog.getByRole('button', { name: 'Save model' }).click()
  await expect(page.getByRole('button', { name: 'Edit limits' })).toBeFocused()
  await expect(page.getByText(/183\.6K input/)).toBeVisible()

  await page.getByRole('button', { name: 'Auto-compaction' }).click()
  await page.getByRole('menuitemradio', { name: '80%' }).click()
  await expect(page.getByRole('button', { name: 'Auto-compaction' })).toHaveText('80%')
  await page.getByRole('button', { name: 'Manual', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Manual', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await page.getByRole('button', { name: 'No tools', exact: true }).click()
  await expect(page.getByRole('button', { name: 'No tools', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await page.getByRole('button', { name: 'Thinking depth' }).click()
  await page.getByRole('menuitemradio', { name: 'Off', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Thinking depth' })).toHaveText('Off')
  await expect(page.getByRole('button', { name: 'Compaction model' })).toHaveText(
    'Follow conversation model'
  )

  await page.getByRole('button', { name: 'Providers', exact: true }).click()
  const edit = page.getByRole('button', { name: `Edit ${provider.modelId}` })
  await edit.hover()
  await expect(page.getByRole('tooltip')).toHaveText(`Edit ${provider.modelId}`)
  await edit.click()
  const modelDialog = page.getByRole('dialog', { name: 'Edit model' })
  await modelDialog.getByRole('button', { name: 'Context window 8K' }).click()
  await expect(modelDialog.getByText(/6,144 input tokens/)).toBeVisible()
  await modelDialog.getByLabel('Context window', { exact: true }).fill('65536')
  await modelDialog.getByLabel('Max output').fill('4096')
  await modelDialog.getByLabel('Temperature').fill('0')
  await modelDialog.getByRole('button', { name: 'Save model' }).click()
  await expect(modelDialog).toBeHidden()
  await expect(edit).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await edit.hover()
  await expect(page.getByRole('tooltip')).toHaveText(`Edit ${provider.modelId}`)

  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.getByRole('radio', { name: 'Dark' }).click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.getByRole('button', { name: 'Back to chat', exact: true }).click()

  await app.relaunch()
  await expect(app.window.locator('html')).toHaveClass(/dark/)
  await app.window.getByRole('button', { name: 'Settings', exact: true }).click()
  await app.window.getByRole('button', { name: `Edit ${provider.modelId}` }).click()
  await expect(app.window.getByLabel('Context window', { exact: true })).toHaveValue('65536')
  await expect(app.window.getByLabel('Max output')).toHaveValue('4096')
  await expect(app.window.getByLabel('Temperature')).toHaveValue('0')
  await app.window.getByRole('button', { name: 'Cancel', exact: true }).click()

  await app.window.getByRole('button', { name: 'General', exact: true }).click()
  await expect(
    app.window.getByRole('button', { name: 'Title generation model', exact: true })
  ).toContainText(provider.modelId)
  await expect(app.window.getByRole('button', { name: 'Title thinking depth' })).toHaveText('Low')

  await app.window.getByRole('button', { name: 'Chat', exact: true }).click()
  await expect(app.window.getByRole('button', { name: 'Auto-compaction' })).toHaveText('80%')
  await expect(app.window.getByRole('button', { name: 'No tools', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(app.window.getByRole('button', { name: 'Thinking depth' })).toHaveText('Off')
  await expect(app.window.getByText(/61\.4K input/)).toBeVisible()
  await app.window.getByRole('button', { name: 'Default', exact: true }).click()
  await expect(app.window.getByRole('button', { name: 'Manual', exact: true })).toBeEnabled()
  await expect(app.window.getByRole('button', { name: 'Manual', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )

  await app.window.getByRole('button', { name: 'Back to chat', exact: true }).click()
  const turn = provider.enqueue({ type: 'text', text: 'Saved model settings.' })
  await expect(app.window.getByRole('button', { name: 'Thinking effort: Off' })).toBeVisible()
  await sendUserMessage(app.window, 'Use my model settings')
  expect(await turn.received).toMatchObject({ max_tokens: 4096, temperature: 0 })
})
