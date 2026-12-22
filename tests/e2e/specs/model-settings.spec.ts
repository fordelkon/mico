import { expect, test } from '../fixtures/local-provider.fixture'
import { sendUserMessage } from '../utils/chat'

test('user enables workflow suggestions when reviewing skills, then the choice persists in dark mode', async ({
  app
}, testInfo) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Skills', exact: true }).click()
  const toggle = page.getByRole('switch', { name: 'Suggest reusable skills' })
  await expect(toggle).not.toBeChecked()
  await toggle.focus()
  await toggle.press('Space')
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeEnabled()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.getByRole('radio', { name: 'Dark' }).click()
  await page.getByRole('button', { name: 'Skills', exact: true }).click()
  await expect(toggle).toBeChecked()
  await page.screenshot({ path: testInfo.outputPath('skills-dark.png'), scale: 'css' })
})

test('user edits model limits when configuring a provider, then chat uses the saved values after restart', async ({
  app,
  provider
}, testInfo) => {
  const page = app.window
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const edit = page.getByRole('button', { name: `Edit ${provider.modelId}` })
  await edit.hover()
  await page.screenshot({ path: testInfo.outputPath('providers.png'), scale: 'css' })
  await app.electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1280, 900)
  )
  await edit.hover()
  await expect(page.getByRole('tooltip')).toHaveText(`Edit ${provider.modelId}`)
  await edit.click()
  const dialog = page.getByRole('dialog', { name: 'Edit model' })
  await dialog.getByRole('button', { name: 'Context window 8K' }).click()
  await expect(dialog.getByText(/6,144 input tokens/)).toBeVisible()
  await dialog.getByLabel('Context window', { exact: true }).fill('65536')
  await dialog.getByLabel('Max output').fill('4096')
  await dialog.getByLabel('Temperature').fill('0')
  await page.screenshot({ path: testInfo.outputPath('edit.png'), scale: 'css' })
  await dialog.getByRole('button', { name: 'Save changes' }).click()
  await expect(dialog).toBeHidden()
  await expect(edit).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await edit.hover()
  await expect(page.getByRole('tooltip')).toHaveText(`Edit ${provider.modelId}`)
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByRole('button', { name: 'Thinking depth' }).click()
  await page.getByRole('menuitemradio', { name: 'Off', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Thinking depth' })).toHaveText('Off')
  await page.screenshot({ path: testInfo.outputPath('new-chats.png'), scale: 'css' })
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await app.relaunch()
  await app.window.getByRole('button', { name: 'Settings', exact: true }).click()
  await app.window.getByRole('button', { name: `Edit ${provider.modelId}` }).click()
  await expect(app.window.getByLabel('Context window', { exact: true })).toHaveValue('65536')
  await app.window.getByRole('button', { name: 'Cancel', exact: true }).click()
  await app.window.getByRole('button', { name: 'Back', exact: true }).click()
  provider.enqueue({ type: 'text', text: 'Saved model settings.' })
  await expect(app.window.getByRole('button', { name: 'Thinking effort: Off' })).toBeVisible()
  await sendUserMessage(app.window, 'Use my model settings')
  expect(provider.requests[0]).toMatchObject({ max_tokens: 4096, temperature: 0 })
})

test('user chooses a thinking effort when hovering the selector, then focus returns without a tooltip', async ({
  app
}) => {
  const page = app.window
  const trigger = page.getByRole('button', { name: /^Thinking effort:/ })
  const tooltip = page.getByRole('tooltip')
  await trigger.hover()
  await expect(tooltip).toBeVisible()
  await trigger.click()
  await page.getByRole('menuitemradio', { name: /^High/ }).click()
  await expect(trigger).toBeFocused()
  await expect(tooltip).toHaveCount(0)
  await trigger.hover()
  await expect(tooltip).toHaveText('Thinking effort: High')
})
