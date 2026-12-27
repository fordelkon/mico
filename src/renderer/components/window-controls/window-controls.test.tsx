import type { WindowControlsAPI } from '@shared/ipc/contracts'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { WindowControls } from './window-controls'

type FocusListener = (isFocused: boolean) => void

let focusListener: FocusListener | undefined

// Only members the component reads on mount; click handlers stay unexercised here.
const windowControls = {
  isFocused: vi.fn<WindowControlsAPI['isFocused']>(),
  isFullScreen: vi.fn<WindowControlsAPI['isFullScreen']>(),
  isMaximized: vi.fn<WindowControlsAPI['isMaximized']>(),
  onFocusChange: vi.fn<WindowControlsAPI['onFocusChange']>(),
  onFullScreenChange: vi.fn<WindowControlsAPI['onFullScreenChange']>(),
  onMaximizedChange: vi.fn<WindowControlsAPI['onMaximizedChange']>()
}

describe('WindowControls', () => {
  beforeEach(() => {
    focusListener = undefined
    windowControls.isFocused.mockReset()
    windowControls.isFocused.mockResolvedValue(true)
    windowControls.isFullScreen.mockReset()
    windowControls.isFullScreen.mockResolvedValue(false)
    windowControls.isMaximized.mockReset()
    windowControls.isMaximized.mockResolvedValue(false)
    windowControls.onFocusChange.mockReset()
    windowControls.onFocusChange.mockImplementation((listener: FocusListener) => {
      focusListener = listener
      return () => undefined
    })
    windowControls.onFullScreenChange.mockReset()
    windowControls.onFullScreenChange.mockReturnValue(() => undefined)
    windowControls.onMaximizedChange.mockReset()
    windowControls.onMaximizedChange.mockReturnValue(() => undefined)

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { windowControls: { ...windowControls, platform: 'darwin' } }
    })
  })

  it('user sees the controls track focus when native focus changes, then colors update', async () => {
    render(<WindowControls />)

    const controls = screen.getByRole('group', { name: 'Window controls' })
    expect(screen.queryByRole('banner')).not.toBeInTheDocument()
    await act(async () => undefined)

    expect(windowControls.isFocused).toHaveBeenCalledOnce()
    expect(focusListener).toBeDefined()
    expect(controls).toHaveAttribute('data-window-focused', 'true')

    act(() => {
      focusListener?.(false)
    })
    expect(controls).toHaveAttribute('data-window-focused', 'false')

    act(() => {
      focusListener?.(true)
    })

    expect(controls).toHaveAttribute('data-window-focused', 'true')
  })

  it.each(['darwin', 'win32'] as const)(
    'user views window controls when rendered on %s, then native chrome opts out of ink overlays',
    async (platform) => {
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: { windowControls: { ...windowControls, platform } }
      })

      render(<WindowControls />)
      await act(async () => undefined)

      const buttons = screen.getAllByRole('button')
      expect(buttons).toHaveLength(3)
      for (const button of buttons) {
        expect(button).not.toHaveAttribute('data-ink-host')
      }
    }
  )

  it('user loses window focus when hovering a Windows caption control, then stale hover clears', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { windowControls: { ...windowControls, platform: 'win32' } }
    })

    render(<WindowControls />)
    await act(async () => undefined)

    const closeButton = screen.getByRole('button', { name: 'Close' })
    fireEvent.pointerMove(closeButton)
    expect(closeButton).toHaveAttribute('data-hovered', 'true')
    expect(focusListener).toBeDefined()

    act(() => {
      focusListener?.(false)
    })
    expect(closeButton).toHaveAttribute('data-hovered', 'false')
  })
})
