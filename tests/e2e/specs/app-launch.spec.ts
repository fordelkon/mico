import { expect, test } from '../fixtures/electron.fixture'
import { waitForAppReady } from '../utils/wait-helpers'

test.describe('App launch', () => {
  test('user starts the app when it launches, then the window opens with the composer ready', async ({
    electronApp,
    mainWindow
  }, testInfo) => {
    await waitForAppReady(mainWindow)
    const capabilities = await mainWindow.evaluate(() => ({
      genericElectronBridge: 'electron' in window,
      platform: document.querySelector('[data-platform]')?.getAttribute('data-platform')
    }))
    expect(capabilities).toEqual({ genericElectronBridge: false, platform: process.platform })

    await expect
      .poll(() =>
        electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMaximized())
      )
      .toBe(true)

    const bounds = await electronApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return window?.getBounds()
    })

    // The OS clamps the window into the visible work area, which can be
    // smaller than the created size on CI runners; a reasonable size only
    // needs to prove the window actually opened.
    expect(bounds?.width).toBeGreaterThan(400)
    expect(bounds?.height).toBeGreaterThan(300)
    await expect(mainWindow.getByRole('textbox', { name: 'Message' })).toBeVisible()

    const screenshotPath = testInfo.outputPath('launch-composer.png')
    await mainWindow.screenshot({ path: screenshotPath })
    await testInfo.attach('launch-composer', { path: screenshotPath })
  })
})
