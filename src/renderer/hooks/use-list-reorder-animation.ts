import * as React from 'react'

const REORDER_ANIMATION_DURATION_MS = 320
const REORDER_ANIMATION_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

const prefersReducedMotion = (): boolean =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false

function useListReorderAnimation(orderKey: string) {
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
      const previousRect = previous.get(id)
      if (!previousRect || !element.animate) continue

      const offset = previousRect.top - element.getBoundingClientRect().top
      if (offset !== 0) moves.push({ element, id, offset })
    }

    for (const { element, id, offset } of moves) {
      const animation = element.animate(
        [{ transform: `translateY(${offset}px)` }, { transform: 'translateY(0)' }],
        { duration: REORDER_ANIMATION_DURATION_MS, easing: REORDER_ANIMATION_EASING }
      )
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

export { useListReorderAnimation }
