import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import type { BrowserWindowConstructorOptions, HandlerDetails } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import { MainWindow, type NativeMainWindow, type NativeWindowWebContents } from './main-window'

type WindowOpenHandler = Parameters<NativeWindowWebContents['setWindowOpenHandler']>[0]

function createHandlerDetails(url: string): HandlerDetails {
  return {
    url,
    frameName: '',
    features: '',
    disposition: 'foreground-tab',
    referrer: { url: '', policy: 'default' }
  }
}

function createFakeMainWindowFixture(isPackaged = true) {
  const capturedOptions: BrowserWindowConstructorOptions[] = []
  let windowOpenHandler: WindowOpenHandler | undefined
  const webContentsEmitter = new EventEmitter()
  const windowEmitter = new EventEmitter()

  const webContents: NativeWindowWebContents = {
    id: 1,
    isDestroyed: vi.fn<() => boolean>(() => false),
    send: vi.fn<NativeWindowWebContents['send']>(),
    on(event, listener) {
      webContentsEmitter.on(event, listener)
    },
    once(event, listener) {
      webContentsEmitter.once(event, listener)
    },
    removeListener(event, listener) {
      webContentsEmitter.removeListener(event, listener)
    },
    setWindowOpenHandler(handler) {
      windowOpenHandler = handler
    }
  }

  const nativeWindow: NativeMainWindow = {
    webContents,
    close: vi.fn<() => void>(),
    focus: vi.fn<() => void>(),
    hide: vi.fn<() => void>(),
    isDestroyed: vi.fn<() => boolean>(() => false),
    isMinimized: vi.fn<() => boolean>(() => false),
    loadFile: vi.fn<(filePath: string) => Promise<void>>(async () => undefined),
    loadURL: vi.fn<(url: string) => Promise<void>>(async () => undefined),
    on(event: string, listener: (event: { preventDefault: () => void }) => void) {
      windowEmitter.on(event, listener)
    },
    restore: vi.fn<() => void>(),
    setWindowButtonVisibility: vi.fn<(visible: boolean) => void>(),
    show: vi.fn<() => void>()
  }

  const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined)
  const mainWindow = new MainWindow(
    {
      shouldKeepWindowOpen: () => false,
      flushProviderDraft: async () => undefined,
      getInitialBackgroundColor: () => '#262624'
    },
    {
      createBrowserWindow: (options) => {
        capturedOptions.push(options)
        return nativeWindow
      },
      isPackaged: () => isPackaged,
      openExternal
    }
  )
  mainWindow.initialize()

  return {
    capturedOptions,
    mainWindow,
    nativeWindow,
    openExternal,
    webContentsEmitter,
    invokeWindowOpen(url: string) {
      if (!windowOpenHandler) throw new Error('MainWindow did not register a window open handler.')
      return windowOpenHandler(createHandlerDetails(url))
    }
  }
}

describe('MainWindow security hardening', () => {
  it('user launches the main window when initializing desktop UI, then renderer sandbox is enabled', () => {
    const fixture = createFakeMainWindowFixture()

    expect(fixture.capturedOptions).toHaveLength(1)
    expect(fixture.capturedOptions[0]?.webPreferences).toMatchObject({
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true
    })
  })

  it.each([
    {
      label: 'https URL',
      input: 'https://example.com/docs?page=1#section',
      expected: 'https://example.com/docs?page=1#section'
    },
    {
      label: 'uppercase HTTPS URL',
      input: 'HTTPS://EXAMPLE.COM/Guide',
      expected: 'https://example.com/Guide'
    },
    {
      label: 'http URL',
      input: 'http://localhost:3000/status',
      expected: 'http://localhost:3000/status'
    },
    {
      label: 'mailto URL',
      input: 'mailto:support@example.com?subject=Help',
      expected: 'mailto:support@example.com?subject=Help'
    }
  ])(
    'user opens an allowed $label when clicking a new-window link, then the popup is denied and external launch runs',
    ({ input, expected }) => {
      const fixture = createFakeMainWindowFixture()

      const decision = fixture.invokeWindowOpen(input)

      expect(decision).toEqual({ action: 'deny' })
      expect(fixture.openExternal).toHaveBeenCalledOnce()
      expect(fixture.openExternal).toHaveBeenCalledWith(expected)
    }
  )

  it.each([
    { label: 'file scheme', url: 'file:///etc/passwd' },
    { label: 'javascript scheme', url: 'javascript:alert(1)' },
    { label: 'smb scheme', url: 'smb://attacker.example/share/payload.exe' },
    { label: 'data scheme', url: 'data:text/html,<script>alert(1)</script>' },
    { label: 'custom OS handler scheme', url: 'ms-msdt:/id%20PCWDiagnostic' },
    { label: 'empty string', url: '' },
    { label: 'malformed URL', url: 'not a valid url' },
    { label: 'unterminated IPv6 host', url: 'http://[::1' }
  ])(
    'user clicks a disallowed $label when opening a new window, then the popup is denied without launching externally',
    ({ url }) => {
      const fixture = createFakeMainWindowFixture()

      const decision = fixture.invokeWindowOpen(url)

      expect(decision).toEqual({ action: 'deny' })
      expect(fixture.openExternal).not.toHaveBeenCalled()
    }
  )

  it('user navigates to an untrusted URL when renderer attempts navigation, then navigation is prevented', () => {
    const fixture = createFakeMainWindowFixture()
    const event = { preventDefault: vi.fn<() => void>() }

    fixture.webContentsEmitter.emit('will-navigate', event, 'https://untrusted.example/phish')

    expect(event.preventDefault).toHaveBeenCalledOnce()
  })
})
