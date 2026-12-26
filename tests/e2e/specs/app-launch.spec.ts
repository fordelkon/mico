import { expect, test } from '../fixtures/electron.fixture'
import { waitForAppReady } from '../utils/wait-helpers'

test.describe('App launch', () => {
  test('user chooses settings when searching from chat, then can edit a nested option', async ({
    mainWindow
  }) => {
    await waitForAppReady(mainWindow)
    await mainWindow.emulateMedia({ reducedMotion: 'reduce' })
    await mainWindow.keyboard.press('ControlOrMeta+k')
    await mainWindow
      .getByPlaceholder('Search chats, actions and settings…')
      .fill('Appearance settings')
    await mainWindow.getByText('Appearance settings', { exact: true }).click()
    await expect(mainWindow.getByRole('heading', { name: 'Appearance', exact: true })).toBeVisible()
    const search = mainWindow.getByRole('combobox', { name: 'Search settings' })
    await search.fill('Prompt cache retention')
    await mainWindow.getByRole('option', { name: /Prompt cache retention/ }).click()
    const control = mainWindow.getByRole('group', { name: 'Prompt cache retention' })
    await expect(control.getByRole('button', { pressed: true })).toBeFocused()
    await mainWindow.getByRole('button', { name: 'Back to chat' }).click()
    await expect(mainWindow.getByRole('textbox', { name: 'Message' })).toBeVisible()
  })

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
