import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { IpcChannel } from '@shared/IpcChannel'
import {
  app,
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  type HandlerDetails,
  shell
} from 'electron'
import icon from '../../../build/icons/512x512.png?asset'
import windowsIcon from '../../../build/icons/icon.ico?asset'
import { type EventSender, sendIpcEvent } from '@main/ipc/event-emitter'
import { registerWindowClosingHandlers } from './lifecycle'

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:'])

function parseSafeExternalUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol) ? parsed.toString() : null
  } catch {
    return null
  }
}

type WindowOpenDecision = { action: 'deny' }
type CloseEvent = { preventDefault: () => void }
type NavigationEvent = { preventDefault: () => void }

interface NativeWindowWebContents extends EventSender {
  readonly id: number
  on(event: 'will-navigate', listener: (event: NavigationEvent, url: string) => void): void
  once(event: 'destroyed', listener: () => void): void
  removeListener(event: 'destroyed', listener: () => void): void
  setWindowOpenHandler(handler: (details: HandlerDetails) => WindowOpenDecision): void
}

interface NativeMainWindow {
  readonly webContents: NativeWindowWebContents
  close: () => void
  focus: () => void
  hide: () => void
  isDestroyed: () => boolean
  isMinimized: () => boolean
  loadFile: (filePath: string) => Promise<void>
  loadURL: (url: string) => Promise<void>
  on(event: 'close', listener: (event: CloseEvent) => void): void
  on(
    event:
      | 'closed'
      | 'enter-full-screen'
      | 'leave-full-screen'
      | 'maximize'
      | 'unmaximize'
      | 'focus'
      | 'blur'
      | 'ready-to-show',
    listener: () => void
  ): void
  restore: () => void
  setWindowButtonVisibility: (visible: boolean) => void
  show: () => void
}

type MainWindowDependencies = {
  createBrowserWindow: (options: BrowserWindowConstructorOptions) => NativeMainWindow
  isPackaged: () => boolean
  openExternal: (url: string) => Promise<void>
}

const electronDependencies: MainWindowDependencies = {
  createBrowserWindow: (options) => new BrowserWindow(options),
  isPackaged: () => app.isPackaged,
  openExternal: (url) => shell.openExternal(url)
}

type MainWindowOptions = {
  shouldKeepWindowOpen: () => boolean
  confirmClose?: () => boolean
  flushProviderDraft: (window: NativeMainWindow) => Promise<void>
  getInitialBackgroundColor: () => string
}

class MainWindow {
  private mainWindow: NativeMainWindow | undefined

  private readonly closingWindowIds = new Set<number>()

  constructor(
    private readonly options: MainWindowOptions,
    private readonly dependencies: MainWindowDependencies = electronDependencies
  ) {}

  initialize(): void {
    this.createWindow()
  }

  isTrustedRendererUrl(url: string): boolean {
    try {
      if (!this.dependencies.isPackaged() && process.env['ELECTRON_RENDERER_URL']) {
        return new URL(url).origin === new URL(process.env['ELECTRON_RENDERER_URL']).origin
      }

      return url === pathToFileURL(join(__dirname, '../renderer/index.html')).toString()
    } catch {
      return false
    }
  }

  getWindow(): NativeMainWindow | undefined {
    return this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : undefined
  }

  show(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this.createWindow()
      return
    }

    if (this.mainWindow.isMinimized()) this.mainWindow.restore()
    this.mainWindow.show()
    this.mainWindow.focus()
  }

  async prepareToQuit(): Promise<void> {
    const window = this.mainWindow
    if (!window || window.isDestroyed()) return

    const windowId = window.webContents.id
    try {
      await this.options.flushProviderDraft(window)
    } finally {
      // Only the resumed Quit may bypass the already settled draft boundary.
      if (!window.isDestroyed()) this.closingWindowIds.add(windowId)
    }
  }

  private createWindow(): void {
    const windowOptions: BrowserWindowConstructorOptions = {
      width: 1000,
      height: 800,
      minWidth: 1000,
      minHeight: 800,
      backgroundColor: this.options.getInitialBackgroundColor(),
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: true
      }
    }
    if (process.platform === 'win32') {
      windowOptions.frame = false
      windowOptions.roundedCorners = true
      windowOptions.icon = windowsIcon
    } else if (process.platform === 'darwin') {
      windowOptions.acceptFirstMouse = true
      windowOptions.titleBarStyle = 'hidden'
    } else if (process.platform === 'linux') {
      windowOptions.icon = icon
    }
    const window = this.dependencies.createBrowserWindow(windowOptions)
    this.mainWindow = window
    registerWindowClosingHandlers({
      closingWindowIds: this.closingWindowIds,
      confirmClose: this.options.confirmClose,
      flushProviderDraft: this.options.flushProviderDraft,
      shouldKeepWindowOpen: this.options.shouldKeepWindowOpen,
      window
    })

    if (process.platform === 'darwin') {
      window.setWindowButtonVisibility(false)
    }

    window.on('enter-full-screen', () => {
      sendIpcEvent(window.webContents, IpcChannel.WindowControls_FullscreenChanged, true)
    })
    window.on('leave-full-screen', () => {
      sendIpcEvent(window.webContents, IpcChannel.WindowControls_FullscreenChanged, false)
    })
    window.on('maximize', () => {
      sendIpcEvent(window.webContents, IpcChannel.WindowControls_MaximizedChanged, true)
    })
    window.on('unmaximize', () => {
      sendIpcEvent(window.webContents, IpcChannel.WindowControls_MaximizedChanged, false)
    })
    window.on('focus', () => {
      sendIpcEvent(window.webContents, IpcChannel.WindowControls_FocusChanged, true)
    })
    window.on('blur', () => {
      sendIpcEvent(window.webContents, IpcChannel.WindowControls_FocusChanged, false)
    })

    window.on('ready-to-show', () => {
      window.show()
    })

    window.webContents.on('will-navigate', (event, url) => {
      if (!this.isTrustedRendererUrl(url)) event.preventDefault()
    })

    window.webContents.setWindowOpenHandler((details) => {
      const safeUrl = parseSafeExternalUrl(details.url)
      if (safeUrl) void this.dependencies.openExternal(safeUrl)
      return { action: 'deny' }
    })

    if (!this.dependencies.isPackaged() && process.env['ELECTRON_RENDERER_URL']) {
      void window.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      void window.loadFile(join(__dirname, '../renderer/index.html'))
    }
  }
}

export {
  MainWindow,
  type MainWindowDependencies,
  type MainWindowOptions,
  type NativeMainWindow,
  type NativeWindowWebContents
}
