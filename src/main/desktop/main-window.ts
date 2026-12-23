import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { IpcChannel } from '@shared/IpcChannel'
import { app, BrowserWindow, type BrowserWindowConstructorOptions, shell } from 'electron'
import icon from '../../../build/icons/512x512.png?asset'
import windowsIcon from '../../../build/icons/icon.ico?asset'
import { sendIpcEvent } from '@main/ipc/define-channel'
import { registerWindowClosingHandlers } from './lifecycle'

type MainWindowOptions = {
  shouldKeepWindowOpen: () => boolean
  confirmClose?: () => boolean
  flushProviderDraft: (window: BrowserWindow) => Promise<void>
  getInitialBackgroundColor: () => string
}

class MainWindow {
  private mainWindow: BrowserWindow | undefined

  private readonly closingWindowIds = new Set<number>()

  constructor(private readonly options: MainWindowOptions) {}

  initialize(): void {
    this.createWindow()
  }

  isTrustedRendererUrl(url: string): boolean {
    try {
      if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
        return new URL(url).origin === new URL(process.env['ELECTRON_RENDERER_URL']).origin
      }

      return url === pathToFileURL(join(__dirname, '../renderer/index.html')).toString()
    } catch {
      return false
    }
  }

  getWindow(): BrowserWindow | undefined {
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
        sandbox: false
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
    const window = new BrowserWindow(windowOptions)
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
      void shell.openExternal(details.url)
      return { action: 'deny' }
    })

    if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
      void window.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      void window.loadFile(join(__dirname, '../renderer/index.html'))
    }
  }
}

export { MainWindow, type MainWindowOptions }
