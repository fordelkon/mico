import { DEFAULT_WORKSPACE_DOCK_WIDTH, WORKSPACE_DOCK_KEYBOARD_RESIZE_STEP } from '@renderer/lib'
import * as React from 'react'
import {
  clampDockWidth,
  getDynamicMaxDockWidth,
  getExpandedDockWidth,
  getMaxAllowedDockWidth,
  readStoredDockWidth,
  writeStoredDockWidth
} from './workspace-dock-helpers'

interface DragResizeSession {
  readonly startX: number
  readonly startWidth: number
  latestWidth: number
}

function useWorkspaceDockResize(availableWidth?: number) {
  const [width, setWidth] = React.useState<number>(readStoredDockWidth)
  const [expanded, setExpanded] = React.useState(false)
  const [restoreWidth, setRestoreWidth] = React.useState<number>(DEFAULT_WORKSPACE_DOCK_WIDTH)
  const [isResizing, setIsResizing] = React.useState(false)
  const dragSessionRef = React.useRef<DragResizeSession | null>(null)

  const maxAllowedWidth = getMaxAllowedDockWidth(availableWidth)
  const effectiveWidth = clampDockWidth(width, maxAllowedWidth)

  // Track pointer dragging globally while resizing so fast cursor travel stays smooth.
  React.useEffect(() => {
    if (!isResizing) return

    const previousUserSelect = document.body.style.userSelect
    const previousCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    const handlePointerMove = (event: PointerEvent): void => {
      const drag = dragSessionRef.current
      if (!drag) return
      const deltaX = drag.startX - event.clientX
      const nextWidth = clampDockWidth(
        drag.startWidth + deltaX,
        getDynamicMaxDockWidth(availableWidth)
      )
      drag.latestWidth = nextWidth
      setWidth(nextWidth)
    }

    const finishDrag = (): void => {
      const drag = dragSessionRef.current
      dragSessionRef.current = null
      setIsResizing(false)
      setExpanded(false)
      if (drag) {
        writeStoredDockWidth(drag.latestWidth)
      }
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)

    return () => {
      document.body.style.userSelect = previousUserSelect
      document.body.style.cursor = previousCursor
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
    }
  }, [availableWidth, isResizing])

  const handleToggleExpand = React.useCallback((): void => {
    if (expanded) {
      const restored = clampDockWidth(restoreWidth, maxAllowedWidth)
      setWidth(restored)
      setExpanded(false)
      writeStoredDockWidth(restored)
      return
    }
    const expandedWidth = getExpandedDockWidth(maxAllowedWidth, availableWidth)
    setRestoreWidth(effectiveWidth)
    setWidth(expandedWidth)
    setExpanded(true)
    writeStoredDockWidth(expandedWidth)
  }, [availableWidth, effectiveWidth, expanded, maxAllowedWidth, restoreWidth])

  const handleSashPointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture?.(event.pointerId)
      dragSessionRef.current = {
        startX: event.clientX,
        startWidth: effectiveWidth,
        latestWidth: effectiveWidth
      }
      setIsResizing(true)
    },
    [effectiveWidth]
  )

  const handleSashDoubleClick = React.useCallback((): void => {
    const resetWidth = clampDockWidth(DEFAULT_WORKSPACE_DOCK_WIDTH, maxAllowedWidth)
    setWidth(resetWidth)
    setExpanded(false)
    writeStoredDockWidth(resetWidth)
  }, [maxAllowedWidth])

  const handleSashKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        const nextWidth = clampDockWidth(
          effectiveWidth + WORKSPACE_DOCK_KEYBOARD_RESIZE_STEP,
          maxAllowedWidth
        )
        setWidth(nextWidth)
        setExpanded(false)
        writeStoredDockWidth(nextWidth)
        return
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        const nextWidth = clampDockWidth(
          effectiveWidth - WORKSPACE_DOCK_KEYBOARD_RESIZE_STEP,
          maxAllowedWidth
        )
        setWidth(nextWidth)
        setExpanded(false)
        writeStoredDockWidth(nextWidth)
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        const resetWidth = clampDockWidth(DEFAULT_WORKSPACE_DOCK_WIDTH, maxAllowedWidth)
        setWidth(resetWidth)
        setExpanded(false)
        writeStoredDockWidth(resetWidth)
      }
    },
    [effectiveWidth, maxAllowedWidth]
  )

  return {
    effectiveWidth,
    maxAllowedWidth,
    expanded,
    isResizing,
    handleToggleExpand,
    handleSashPointerDown,
    handleSashDoubleClick,
    handleSashKeyDown
  }
}

export { useWorkspaceDockResize }
