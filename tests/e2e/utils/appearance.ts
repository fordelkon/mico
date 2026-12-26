import { expect, type Page } from '@playwright/test'
import type { TestApp } from '../fixtures/electron.fixture'

/** The native minimum is clamped to the display work area on smaller screens. */
export async function resizeToMinimum(app: TestApp): Promise<void> {
  const minimumWidth = await app.electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win.isMaximized()) win.unmaximize()
    const [width, height] = win.getMinimumSize()
    win.setSize(width, height)
    return width
  })
  // Layout uses the content viewport. Windows includes invisible resize borders in outerWidth.
  await expect
    .poll(() => app.window.evaluate(() => window.innerWidth))
    .toBeLessThanOrEqual(minimumWidth + 1)
}

/** Switch the application theme through Settings → Appearance and return to the chat page. */
export async function selectTheme(page: Page, theme: 'Dark' | 'Light'): Promise<void> {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.getByRole('radio', { name: theme, exact: true }).click()
  await page.getByRole('button', { name: 'Back to chat', exact: true }).click()
}
