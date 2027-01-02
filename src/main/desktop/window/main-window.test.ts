import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import type { BrowserWindowConstructorOptions, HandlerDetails, Rectangle } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import {
  MainWindow,
  type MainWindowOptions,
  type NativeMainWindow,
  type NativeWindowWebContents
} from './main-window'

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

const DEFAULT_TEST_WORK_AREA: Rectangle = {
  x: 0,
  y: 33,
  width: 1470,
  height: 865
}

function createFakeMainWindowFixture(
  options: {
    isPackaged?: boolean
    workArea?: Rectangle | undefined
    onWindowStateChange?: MainWindowOptions['onWindowStateChange']
  } = {}
) {
  const isPackaged = options.isPackaged ?? true
  const hasExplicitWorkArea = 'workArea' in options
  const workArea = hasExplicitWorkArea ? options.workArea : DEFAULT_TEST_WORK_AREA
  const capturedOptions: BrowserWindowConstructorOptions[] = []
  let windowOpenHandler: WindowOpenHandler | undefined
  const webContentsEmitter = new EventEmitter()
  const windowEmitter = new EventEmitter()
  const presentationOrder: string[] = []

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

  const maximize = vi.fn<() => void>(() => {
    presentationOrder.push('maximize')
  })
  const show = vi.fn<() => void>(() => {
    presentationOrder.push('show')
  })

  const nativeWindow: NativeMainWindow = {
    webContents,
    close: vi.fn<() => void>(),
    focus: vi.fn<() => void>(),
    hide: vi.fn<() => void>(),
    isDestroyed: vi.fn<() => boolean>(() => false),
    isMinimized: vi.fn<() => boolean>(() => false),
    loadFile: vi.fn<(filePath: string) => Promise<void>>(async () => undefined),
    loadURL: vi.fn<(url: string) => Promise<void>>(async () => undefined),
    maximize,
    on(event: string, listener: (event: { preventDefault: () => void }) => void) {
      windowEmitter.on(event, listener)
    },
    restore: vi.fn<() => void>(),
    setWindowButtonVisibility: vi.fn<(visible: boolean) => void>(),
    show
  }

  const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined)
  const mainWindow = new MainWindow(
    {
      shouldKeepWindowOpen: () => false,
      flushProviderDraft: async () => undefined,
      getInitialBackgroundColor: () => '#262624',
      onWindowStateChange: options.onWindowStateChange
    },
    {
      createBrowserWindow: (windowOptions) => {
        capturedOptions.push(windowOptions)
        return nativeWindow
      },
      getDisplayWorkArea: () => workArea,
      isPackaged: () => isPackaged,
      openExternal
    }
  )
  mainWindow.initialize()

  return {
    capturedOptions,
    mainWindow,
    maximize,
    nativeWindow,
    openExternal,
    presentationOrder,
    show,
    webContentsEmitter,
    windowEmitter,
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

describe('MainWindow state notifications', () => {
  it('user toggles fullscreen, maximize, and focus when window events fire, then onWindowStateChange reports each transition', () => {
    const onWindowStateChange = vi.fn<NonNullable<MainWindowOptions['onWindowStateChange']>>()
    const fixture = createFakeMainWindowFixture({ onWindowStateChange })

    fixture.windowEmitter.emit('enter-full-screen')
    fixture.windowEmitter.emit('leave-full-screen')
    fixture.windowEmitter.emit('maximize')
    fixture.windowEmitter.emit('unmaximize')
    fixture.windowEmitter.emit('focus')
    fixture.windowEmitter.emit('blur')

    expect(onWindowStateChange.mock.calls).toEqual([
      [fixture.nativeWindow, { kind: 'fullscreen', value: true }],
      [fixture.nativeWindow, { kind: 'fullscreen', value: false }],
      [fixture.nativeWindow, { kind: 'maximized', value: true }],
      [fixture.nativeWindow, { kind: 'maximized', value: false }],
      [fixture.nativeWindow, { kind: 'focus', value: true }],
      [fixture.nativeWindow, { kind: 'focus', value: false }]
    ])
  })
})

describe('MainWindow startup sizing', () => {
  it('user opens the app when the window is ready to show, then it maximizes to fill the active display before showing', () => {
    const fixture = createFakeMainWindowFixture({
      workArea: { x: 1440, y: 25, width: 2560, height: 1415 }
    })

    expect(fixture.capturedOptions[0]).toMatchObject({
      x: 2220,
      y: 332,
      width: 1000,
      height: 800,
      minWidth: 1000,
      minHeight: 800,
      show: false
    })
    expect(fixture.maximize).not.toHaveBeenCalled()
    expect(fixture.show).not.toHaveBeenCalled()

    fixture.windowEmitter.emit('ready-to-show')

    expect(fixture.presentationOrder).toEqual(['maximize', 'show'])
  })

  it('user launches the app on a compact display when the work area is smaller than default bounds, then bounds fit the screen', () => {
    const fixture = createFakeMainWindowFixture({
      workArea: { x: 0, y: 24, width: 960, height: 720 }
    })

    expect(fixture.capturedOptions[0]).toMatchObject({
      x: 0,
      y: 24,
      width: 960,
      height: 720,
      minWidth: 960,
      minHeight: 720
    })
  })

  it.each([
    { label: 'unavailable', workArea: undefined },
    { label: 'empty', workArea: { x: 0, y: 0, width: 0, height: 0 } }
  ])(
    'user launches the app when display work area is $label, then default restored bounds are used and the window still maximizes',
    ({ workArea }) => {
      const fixture = createFakeMainWindowFixture({ workArea })

      expect(fixture.capturedOptions[0]).toMatchObject({
        width: 1000,
        height: 800,
        minWidth: 1000,
        minHeight: 800
      })
      expect(fixture.capturedOptions[0]?.x).toBeUndefined()
      expect(fixture.capturedOptions[0]?.y).toBeUndefined()

      fixture.windowEmitter.emit('ready-to-show')

      expect(fixture.presentationOrder).toEqual(['maximize', 'show'])
    }
  )
})
