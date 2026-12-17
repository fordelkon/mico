import { expect, test } from '../fixtures/electron.fixture'

test('user cancels when adding a provider, then focus returns without a stuck tooltip', async ({
  app
}, testInfo) => {
  const page = app.window
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const add = page.getByRole('button', { name: 'Add custom provider' })
  const tooltip = page.getByRole('tooltip', { name: 'Add custom provider' })
  await add.hover()
  await expect(tooltip).toBeVisible()
  await add.click()
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(add).toBeFocused()
  await page.screenshot({ path: testInfo.outputPath('provider-cancel.png') })
  await expect(tooltip).toBeHidden()
  await add.hover()
  await expect(tooltip).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(add).toBeFocused()
  await expect(tooltip).toBeHidden()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(tooltip).toBeVisible()
})
