import './window-controls.css'

import { IconTooltipButton } from '@mico/ui'
import { desktopApi, getDesktopApi, getDesktopPlatform, useIpcEvent } from '@renderer/api'
import { Copy, Minimize2, Minus, MoveDiagonal2, Plus, Square, X } from 'lucide-react'
import * as React from 'react'

type WindowControl = 'close' | 'maximize' | 'minimize'

function isWindowControl(value: string | null): value is WindowControl {
  return value === 'close' || value === 'maximize' || value === 'minimize'
}

const WindowControls = React.memo(function WindowControls(): React.JSX.Element | null {
  const platform = getDesktopPlatform()
  const isMac = platform === 'darwin'
  const isWindows = platform === 'win32'
  const windowControlsApi = getDesktopApi()?.windowControls
  const [isFullScreen, setIsFullScreen] = React.useState(false)
  const [isMaximized, setIsMaximized] = React.useState(false)
  const [isOptionPressed, setIsOptionPressed] = React.useState(false)
  // Frameless controls can retain CSS hover after tray restore, so visual hover uses fresh pointer events.
  const [hoveredControl, setHoveredControl] = React.useState<WindowControl | null>(null)
  const [groupHovered, setGroupHovered] = React.useState(false)
  const [isWindowFocused, setIsWindowFocused] = React.useState(
    () => globalThis.document?.hasFocus() ?? true
  )

  useIpcEvent(windowControlsApi?.onMaximizedChange, setIsMaximized, isMac || isWindows)

  React.useEffect(() => {
    if (!isMac && !isWindows) return undefined

    let isMounted = true
    void desktopApi.windowControls.isMaximized().then((maximized) => {
      if (isMounted) setIsMaximized(maximized)
    })

    return () => {
      isMounted = false
    }
  }, [isMac, isWindows])

  useIpcEvent(
    windowControlsApi?.onFocusChange,
    (isFocused) => {
      if (!isFocused) {
        setHoveredControl(null)
        setGroupHovered(false)
      }
      setIsWindowFocused(isFocused)
    },
    isMac || isWindows
  )

  React.useEffect(() => {
    if (!isMac) return undefined

    let isMounted = true
    void desktopApi.windowControls.isFocused().then((isFocused) => {
      if (isMounted) setIsWindowFocused(isFocused)
    })

    return () => {
      isMounted = false
    }
  }, [isMac])

  useIpcEvent(windowControlsApi?.onFullScreenChange, setIsFullScreen, isMac)

  React.useEffect(() => {
    if (!isMac) return undefined

    let isMounted = true
    const handleBlur = (): void => setIsOptionPressed(false)
    const handleKeyDown = (event: KeyboardEvent): void => setIsOptionPressed(event.altKey)
    const handleKeyUp = (event: KeyboardEvent): void => setIsOptionPressed(event.altKey)

    void desktopApi.windowControls.isFullScreen().then((fullScreen) => {
      if (isMounted) setIsFullScreen(fullScreen)
    })

    window.addEventListener('blur', handleBlur)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)

    return () => {
      isMounted = false
      window.removeEventListener('blur', handleBlur)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
    }
  }, [isMac])

  if (!isMac && !isWindows) return null

  const blurActiveControl = (): void => {
    // Tooltips also open on focus, which persists when a window state change completes.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  }

  const toggleMaximize = (): void => {
    blurActiveControl()
    if (isMaximized) {
      void desktopApi.windowControls.unmaximize()
    } else {
      void desktopApi.windowControls.maximize()
    }
  }

  const closeWindow = (): void => {
    blurActiveControl()
    void desktopApi.windowControls.close()
  }

  const minimizeWindow = (): void => {
    blurActiveControl()
    void desktopApi.windowControls.minimize()
  }

  const toggleFullScreen = (): void => {
    blurActiveControl()
    void desktopApi.windowControls.toggleFullScreen()
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLElement>): void => {
    if (!(event.target instanceof Element)) return

    const control = event.target.closest('[data-window-control]')
    const controlName = control?.getAttribute('data-window-control') ?? null
    setHoveredControl(isWindowControl(controlName) ? controlName : null)
  }

  if (isMac) {
    const isZoomAction = isOptionPressed && !isFullScreen
    const FullScreenIcon = isFullScreen ? Minimize2 : isZoomAction ? Plus : MoveDiagonal2
    const fullScreenLabel = isFullScreen
      ? 'Exit Full Screen'
      : isZoomAction
        ? isMaximized
          ? 'Restore'
          : 'Zoom'
        : 'Enter Full Screen'

    return (
      <div
        role="group"
        aria-label="Window controls"
        className="window-control-group titlebar-control-group"
        data-group-hovered={groupHovered ? 'true' : undefined}
        data-platform={platform}
        data-window-focused={isWindowFocused}
        onPointerEnter={() => setGroupHovered(true)}
        onPointerLeave={() => {
          setGroupHovered(false)
          setHoveredControl(null)
        }}
        onPointerMove={(event) => {
          setGroupHovered(true)
          handlePointerMove(event)
        }}
      >
        <IconTooltipButton
          className="titlebar-button window-control-group__traffic-light window-control-group__close"
          data-hovered={hoveredControl === 'close'}
          data-window-control="close"
          icon={<X aria-hidden="true" />}
          ink={false}
          label="Close"
          onClick={closeWindow}
          tooltipSide="bottom"
        />
        <IconTooltipButton
          className="titlebar-button window-control-group__traffic-light window-control-group__minimize"
          data-hovered={hoveredControl === 'minimize'}
          data-window-control="minimize"
          icon={<Minus aria-hidden="true" />}
          ink={false}
          label="Minimize"
          onClick={minimizeWindow}
          tooltipSide="bottom"
        />
        <IconTooltipButton
          className="titlebar-button window-control-group__traffic-light window-control-group__zoom"
          data-hovered={hoveredControl === 'maximize'}
          data-window-control="maximize"
          icon={<FullScreenIcon aria-hidden="true" />}
          ink={false}
          label={fullScreenLabel}
          onClick={isZoomAction ? toggleMaximize : toggleFullScreen}
          tooltipSide="bottom"
        />
      </div>
    )
  }

  const MaximizeIcon = isMaximized ? Copy : Square
  const maximizeLabel = isMaximized ? 'Restore' : 'Maximize'

  return (
    <div
      role="group"
      aria-label="Window controls"
      className="window-control-group titlebar-control-group"
      data-platform={platform}
      onPointerLeave={() => setHoveredControl(null)}
      onPointerMove={handlePointerMove}
    >
      <IconTooltipButton
        className="titlebar-button"
        data-hovered={hoveredControl === 'minimize'}
        data-window-control="minimize"
        icon={<Minus aria-hidden="true" />}
        ink={false}
        label="Minimize"
        onClick={minimizeWindow}
        tooltipSide="bottom"
      />
      <IconTooltipButton
        className="titlebar-button"
        data-hovered={hoveredControl === 'maximize'}
        data-window-control="maximize"
        icon={<MaximizeIcon aria-hidden="true" />}
        ink={false}
        label={maximizeLabel}
        onClick={toggleMaximize}
        tooltipSide="bottom"
      />
      <IconTooltipButton
        className="titlebar-button window-control-group__close"
        data-hovered={hoveredControl === 'close'}
        data-window-control="close"
        icon={<X aria-hidden="true" />}
        ink={false}
        label="Close"
        onClick={closeWindow}
        tooltipSide="bottom"
      />
    </div>
  )
})

export { WindowControls }
