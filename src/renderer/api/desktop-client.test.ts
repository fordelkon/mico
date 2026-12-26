import { stubWindowApi } from '@renderer/test/window-api'
import { describe, expect, it } from 'vitest'
import {
  desktopApi,
  getDesktopApi,
  getDesktopPlatform,
  hasDesktopApi,
  isLinuxPlatform,
  isMacPlatform,
  isWindowsPlatform
} from './desktop-client'

describe('desktop-client', () => {
  it('user checks platform helpers when preload reports macOS or Windows, then helpers match the live window api', () => {
    stubWindowApi({ windowControls: { platform: 'darwin' } })
    expect(hasDesktopApi()).toBe(true)
    expect(getDesktopApi()).toBe(window.api)
    expect(desktopApi.windowControls.platform).toBe('darwin')
    expect(getDesktopPlatform()).toBe('darwin')
    expect(isMacPlatform()).toBe(true)
    expect(isWindowsPlatform()).toBe(false)
    expect(isLinuxPlatform()).toBe(false)

    stubWindowApi({ windowControls: { platform: 'win32' } })
    expect(desktopApi.windowControls.platform).toBe('win32')
    expect(getDesktopPlatform()).toBe('win32')
    expect(isMacPlatform()).toBe(false)
    expect(isWindowsPlatform()).toBe(true)
    expect(isLinuxPlatform()).toBe(false)
  })

  it('user reads desktop bridge when window api is unavailable, then helpers report unavailable and default to linux', () => {
    expect(hasDesktopApi()).toBe(false)
    expect(getDesktopApi()).toBeUndefined()
    expect(desktopApi.windowControls).toBeUndefined()
    expect(getDesktopPlatform()).toBe('linux')
    expect(isLinuxPlatform()).toBe(true)
    expect(isMacPlatform()).toBe(false)
  })
})
