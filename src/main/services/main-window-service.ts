import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AppearancePreferenceSchema } from '@shared/data/schemas/preference'
import { ThemePreferencesSchema } from '@shared/data/schemas/theme'
import { IpcChannel } from '@shared/IpcChannel'
import type { Appearance, ThemePresetId } from '@shared/theme/theme-registry'
import {
  app,
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  nativeTheme,
  shell
} from 'electron'
import * as z from 'zod'
import icon from '../../../build/icons/512x512.png?asset'
import windowsIcon from '../../../build/icons/icon.ico?asset'
import { registerWindowClosingHandlers } from './window-lifecycle'

const LegacyPreferenceSchema = z.object({ appearance: AppearancePreferenceSchema })

const DEFAULT_BACKGROUND_COLORS = {
  dark: '#262624',
  light: '#faf9f5'
} as const satisfies Record<Appearance, string>

const PRESET_BACKGROUND_COLORS = {
  'mico-default': DEFAULT_BACKGROUND_COLORS,
  nord: { dark: '#2e3440' },
  'one-nord-light': { light: '#eff2f7' },
  'tokyo-night': { dark: '#1f2335' },
  'catppuccin-mocha': { dark: '#181825' },
  'catppuccin-latte': { light: '#eff1f5' },
  'gruvbox-dark': { dark: '#282828' },
  'gruvbox-light': { light: '#fbf1c7' },
  'material-palenight': { dark: '#1b1e2b' },
  'material-lighter': { light: '#fafafa' },
  'rose-pine-moon': { dark: '#232136' },
  'rose-pine-dawn': { light: '#faf4ed' },
  'solarized-dark': { dark: '#002b36' },
  'solarized-light': { light: '#fdf6e3' },
  'vitesse-dark': { dark: '#121212' },
  'vitesse-light': { light: '#fcfcfb' },
  dracula: { dark: '#21222c' },
  monokai: { dark: '#1e1f1c' },
  'one-dark-pro': { dark: '#21252b' }
} as const satisfies Record<ThemePresetId, Partial<Record<Appearance, string>>>

function resolveInitialWindowBackgroundColor(
  appearance: Appearance,
  presetId: ThemePresetId = 'mico-default'
): string {
  const presetColors: Partial<Record<Appearance, string>> = PRESET_BACKGROUND_COLORS[presetId]
  return presetColors[appearance] ?? DEFAULT_BACKGROUND_COLORS[appearance]
}

function readPersistedWindowBackgroundColor(
  userDataPath: string,
  shouldUseDarkColors: boolean
): string {
  const systemAppearance: Appearance = shouldUseDarkColors ? 'dark' : 'light'

  try {
    const contents = readFileSync(join(userDataPath, 'preferences.json'), 'utf8')
    const rawValue: unknown = JSON.parse(contents)
    const parsed = ThemePreferencesSchema.safeParse(rawValue)
    if (parsed.success) {
      const appearance: Appearance =
        parsed.data.appearancePreference === 'system'
          ? systemAppearance
          : parsed.data.appearancePreference
      const presetId =
        appearance === 'light' ? parsed.data.themePresetLight : parsed.data.themePresetDark
      return resolveInitialWindowBackgroundColor(appearance, presetId)
    }

    const legacy = LegacyPreferenceSchema.safeParse(rawValue)
    if (legacy.success) {
      const appearance: Appearance =
        legacy.data.appearance === 'system' ? systemAppearance : legacy.data.appearance
      return resolveInitialWindowBackgroundColor(appearance, 'mico-default')
    }
  } catch {
    // Fall back to the resolved system appearance default when preferences are missing or unreadable.
  }

  return resolveInitialWindowBackgroundColor(systemAppearance, 'mico-default')
}

class MainWindowService {
  private mainWindow: BrowserWindow | undefined

  private readonly closingWindowIds = new Set<number>()

  constructor(
    private readonly shouldKeepWindowOpen: () => boolean,
    private readonly flushProviderDraft: (window: BrowserWindow) => Promise<void>,
    private readonly getInitialBackgroundColor: () => string = () =>
      readPersistedWindowBackgroundColor(app.getPath('userData'), nativeTheme.shouldUseDarkColors)
  ) {}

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
      await this.flushProviderDraft(window)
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
      backgroundColor: this.getInitialBackgroundColor(),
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
      flushProviderDraft: this.flushProviderDraft,
      shouldKeepWindowOpen: this.shouldKeepWindowOpen,
      window
    })

    if (process.platform === 'darwin') {
      window.setWindowButtonVisibility(false)
    }

    window.on('enter-full-screen', () => {
      window.webContents.send(IpcChannel.WindowControls_FullscreenChanged, true)
    })
    window.on('leave-full-screen', () => {
      window.webContents.send(IpcChannel.WindowControls_FullscreenChanged, false)
    })
    window.on('maximize', () => {
      window.webContents.send(IpcChannel.WindowControls_MaximizedChanged, true)
    })
    window.on('unmaximize', () => {
      window.webContents.send(IpcChannel.WindowControls_MaximizedChanged, false)
    })
    window.on('focus', () => {
      window.webContents.send(IpcChannel.WindowControls_FocusChanged, true)
    })
    window.on('blur', () => {
      window.webContents.send(IpcChannel.WindowControls_FocusChanged, false)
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

export {
  MainWindowService,
  readPersistedWindowBackgroundColor,
  resolveInitialWindowBackgroundColor
}
