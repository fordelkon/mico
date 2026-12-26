import * as React from 'react'

const REORDER_ANIMATION_DURATION_MS = 220
const REORDER_ANIMATION_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const LONG_JUMP_THRESHOLD_PX = 360

type UseListReorderAnimationResult = {
  capture: () => void
  itemRef: (id: string) => (element: HTMLElement | null) => void
}

const prefersReducedMotion = (element?: HTMLElement | null): boolean =>
  (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false) ||
  document.documentElement.dataset.motion === 'reduced' ||
  Boolean(element?.closest('[data-motion="reduced"]'))

function useListReorderAnimation(orderKey: string): UseListReorderAnimationResult {
  const elements = React.useRef(new Map<string, HTMLElement>())
  const previousRects = React.useRef<Map<string, DOMRect> | null>(null)
  const animations = React.useRef(new Map<string, Animation>())

  const capture = React.useCallback((): void => {
    previousRects.current = new Map(
      [...elements.current].map(([id, element]) => [id, element.getBoundingClientRect()])
    )
  }, [])

  const itemRef = React.useCallback(
    (id: string) =>
      (element: HTMLElement | null): void => {
        if (element) {
          elements.current.set(id, element)
        } else {
          elements.current.delete(id)
          animations.current.get(id)?.cancel()
          animations.current.delete(id)
        }
      },
    []
  )

  React.useLayoutEffect(() => {
    const previous = previousRects.current
    previousRects.current = null
    if (!previous) return

    // Cancel in-flight animations before measuring so rapid toggles read resting layout positions.
    for (const animation of animations.current.values()) animation.cancel()
    animations.current.clear()

    if (prefersReducedMotion()) return

    const moves: { element: HTMLElement; id: string; offset: number }[] = []
    for (const [id, element] of elements.current) {
      if (prefersReducedMotion(element)) continue

      const previousRect = previous.get(id)
      if (!previousRect || !element.animate) continue

      const offset = previousRect.top - element.getBoundingClientRect().top
      if (offset !== 0) moves.push({ element, id, offset })
    }

    for (const { element, id, offset } of moves) {
      const keyframes: Keyframe[] =
        Math.abs(offset) > LONG_JUMP_THRESHOLD_PX
          ? [
              { opacity: 0.72, transform: `translateY(${offset}px)` },
              { opacity: 1, transform: 'translateY(0)' }
            ]
          : [{ transform: `translateY(${offset}px)` }, { transform: 'translateY(0)' }]
      const animation = element.animate(keyframes, {
        duration: REORDER_ANIMATION_DURATION_MS,
        easing: REORDER_ANIMATION_EASING
      })
      animations.current.set(id, animation)
      animation.onfinish = () => {
        if (animations.current.get(id) === animation) {
          animations.current.delete(id)
        }
      }
    }
  }, [orderKey])

  React.useEffect(() => {
    const activeAnimations = animations.current
    return () => {
      for (const animation of activeAnimations.values()) animation.cancel()
      activeAnimations.clear()
    }
  }, [])

  return { capture, itemRef }
}

export { type UseListReorderAnimationResult, useListReorderAnimation }
