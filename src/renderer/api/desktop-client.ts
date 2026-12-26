import type { DesktopApi, WindowControlsAPI } from '@shared/ipc/contracts'

type DesktopPlatform = WindowControlsAPI['platform']

/**
 * Returns the live preload-exposed desktop IPC bridge when running inside
 * Electron (or a test harness that stubs `window.api`), or `undefined` when
 * unavailable.
 */
function getDesktopApi(): DesktopApi | undefined {
  const hostWindow: Window | undefined = globalThis.window
  if (!hostWindow) return undefined
  const api: DesktopApi | undefined = hostWindow.api
  return api
}

/** Reports whether the desktop preload IPC bridge is attached to `window.api`. */
function hasDesktopApi(): boolean {
  return getDesktopApi() !== undefined
}

// SAFETY: Every property lookup forwards dynamically to the live `window.api` object so
// callers can import `desktopApi` once while test harnesses replace `window.api` per case.
const desktopApi = new Proxy({} as DesktopApi, {
  get(_target, prop) {
    const api = getDesktopApi()
    if (!api) return undefined
    if (prop in api) {
      // SAFETY: `prop in api` verified this key exists on the live DesktopApi object.
      return api[prop as keyof DesktopApi]
    }
    return undefined
  },
  has(_target, prop) {
    const api = getDesktopApi()
    return api !== undefined && prop in api
  }
})

/**
 * Single source of truth for the host desktop platform in the renderer.
 * Falls back to `'linux'` when preload platform metadata is absent.
 */
function getDesktopPlatform(): DesktopPlatform {
  const platform = getDesktopApi()?.windowControls?.platform
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') {
    return platform
  }
  return 'linux'
}

function isMacPlatform(): boolean {
  return getDesktopPlatform() === 'darwin'
}

function isWindowsPlatform(): boolean {
  return getDesktopPlatform() === 'win32'
}

function isLinuxPlatform(): boolean {
  return getDesktopPlatform() === 'linux'
}

export {
  desktopApi,
  getDesktopApi,
  getDesktopPlatform,
  hasDesktopApi,
  isLinuxPlatform,
  isMacPlatform,
  isWindowsPlatform,
  type DesktopPlatform
}
