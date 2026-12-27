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
  lastCommittedBucket: string | null
}

interface UseWorkspaceDockResizeOptions {
  readonly availableWidth?: number
  readonly asideRef?: React.RefObject<HTMLElement | null>
  readonly sashRef?: React.RefObject<HTMLDivElement | null>
  readonly getLayoutBucket?: (width: number) => string
}

function useWorkspaceDockResize({
  availableWidth,
  asideRef,
  sashRef,
  getLayoutBucket
}: UseWorkspaceDockResizeOptions = {}) {
  const [width, setWidth] = React.useState<number>(readStoredDockWidth)
  const [expanded, setExpanded] = React.useState(false)
  const [restoreWidth, setRestoreWidth] = React.useState<number>(DEFAULT_WORKSPACE_DOCK_WIDTH)
  const [isResizing, setIsResizing] = React.useState(false)
  const dragSessionRef = React.useRef<DragResizeSession | null>(null)
  const getLayoutBucketRef = React.useRef(getLayoutBucket)

  React.useLayoutEffect(() => {
    getLayoutBucketRef.current = getLayoutBucket
  }, [getLayoutBucket])

  const maxAllowedWidth = getMaxAllowedDockWidth(availableWidth)
  const effectiveWidth = clampDockWidth(width, maxAllowedWidth)

  // Track pointer dragging globally while resizing so fast cursor travel stays smooth.
  // Live pixels update CSS custom property + sash aria-valuenow directly inside rAF;
  // React state only commits when crossing a layout threshold or on drag end.
  React.useEffect(() => {
    if (!isResizing) return

    const previousUserSelect = document.body.style.userSelect
    const previousCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    let frameId: number | null = null

    const applyLiveDomWidth = (nextWidth: number): void => {
      asideRef?.current?.style.setProperty('--workspace-dock-width', `${nextWidth}px`)
      sashRef?.current?.setAttribute('aria-valuenow', String(nextWidth))
    }

    const handlePointerMove = (event: PointerEvent): void => {
      const drag = dragSessionRef.current
      if (!drag) return
      const deltaX = drag.startX - event.clientX
      const nextWidth = clampDockWidth(
        drag.startWidth + deltaX,
        getDynamicMaxDockWidth(availableWidth)
      )
      if (nextWidth === drag.latestWidth) return
      drag.latestWidth = nextWidth

      const bucketFn = getLayoutBucketRef.current
      const nextBucket = bucketFn ? bucketFn(nextWidth) : null
      const crossedThreshold = bucketFn ? nextBucket !== drag.lastCommittedBucket : !asideRef

      if (crossedThreshold) {
        drag.lastCommittedBucket = nextBucket
        applyLiveDomWidth(nextWidth)
        setWidth(nextWidth)
        return
      }

      if (window.requestAnimationFrame) {
        if (frameId === null) {
          frameId = window.requestAnimationFrame(() => {
            frameId = null
            const activeDrag = dragSessionRef.current
            if (activeDrag) applyLiveDomWidth(activeDrag.latestWidth)
          })
        }
      } else {
        applyLiveDomWidth(nextWidth)
      }
    }

    const finishDrag = (): void => {
      if (frameId !== null && window.cancelAnimationFrame) {
        window.cancelAnimationFrame(frameId)
        frameId = null
      }
      const drag = dragSessionRef.current
      dragSessionRef.current = null
      setIsResizing(false)
      setExpanded(false)
      if (drag) {
        applyLiveDomWidth(drag.latestWidth)
        setWidth(drag.latestWidth)
        writeStoredDockWidth(drag.latestWidth)
      }
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)

    return () => {
      if (frameId !== null && window.cancelAnimationFrame) {
        window.cancelAnimationFrame(frameId)
      }
      document.body.style.userSelect = previousUserSelect
      document.body.style.cursor = previousCursor
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
    }
  }, [asideRef, availableWidth, isResizing, sashRef])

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
        latestWidth: effectiveWidth,
        lastCommittedBucket: getLayoutBucketRef.current?.(effectiveWidth) ?? null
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

export { type UseWorkspaceDockResizeOptions, useWorkspaceDockResize }
