import * as React from 'react'

type HighlightBox = { height: number; top: number }
type HighlightKey = number | string

type GlidingHighlightItemProps<T extends HTMLElement> = {
  onFocus: React.FocusEventHandler<T>
  onMouseEnter: React.MouseEventHandler<T>
  onPointerEnter: React.PointerEventHandler<T>
  ref: React.RefCallback<T>
}

type GlidingHighlightContainerProps = {
  onBlur: React.FocusEventHandler<HTMLElement>
  onMouseLeave: () => void
  onPointerLeave: React.PointerEventHandler<HTMLElement>
}

type GlidingHighlightProps = {
  'aria-hidden': true
  'data-instant'?: 'true'
  className: string
  style: React.CSSProperties
}

type UseGlidingHighlightResult<T extends HTMLElement> = {
  clearHighlight: () => void
  containerProps: GlidingHighlightContainerProps
  getItemProps: (key: HighlightKey) => GlidingHighlightItemProps<T>
  highlightProps: GlidingHighlightProps
}

const isReducedMotion = (element?: Element | null): boolean =>
  (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false) ||
  document.documentElement.dataset.motion === 'reduced' ||
  Boolean(element?.closest('[data-motion="reduced"]'))

function useGlidingHighlight<T extends HTMLElement>(): UseGlidingHighlightResult<T> {
  const itemRefs = React.useRef(new Map<HighlightKey, T>())
  const itemProps = React.useRef(new Map<HighlightKey, GlidingHighlightItemProps<T>>())
  const activeKeyRef = React.useRef<HighlightKey | null>(null)
  const measuredKeyRef = React.useRef<HighlightKey | null>(null)
  const engagedRef = React.useRef(false)
  const lastPointerTypeRef = React.useRef<string | null>(null)
  const observerRef = React.useRef<ResizeObserver | null>(null)
  const observedRef = React.useRef(new Set<Element>())
  const mountedRef = React.useRef(false)
  const syncScheduledRef = React.useRef(false)
  const [box, setBox] = React.useState<HighlightBox | null>(null)
  const [activeKey, setActiveKey] = React.useState<HighlightKey | null>(null)
  const [engaged, setEngaged] = React.useState(false)
  const [instant, setInstant] = React.useState(true)
  const [reducedMotion, setReducedMotion] = React.useState(false)

  const measure = React.useCallback((): void => {
    const key = activeKeyRef.current
    if (key === null) return

    const item = itemRefs.current.get(key)
    if (!item) return

    const nextBox = { height: item.offsetHeight, top: item.offsetTop }
    setBox((currentBox) =>
      currentBox?.height === nextBox.height && currentBox.top === nextBox.top ? currentBox : nextBox
    )
  }, [])

  const syncObserved = React.useCallback(
    (targets: Element[]): void => {
      const ResizeObserverClass = window.ResizeObserver
      if (!ResizeObserverClass) return

      if (!observerRef.current) {
        if (targets.length === 0) return
        observerRef.current = new ResizeObserverClass(measure)
      }

      const observer = observerRef.current
      const nextObserved = new Set(targets)
      for (const element of observedRef.current) {
        if (!nextObserved.has(element)) {
          observer.unobserve(element)
          observedRef.current.delete(element)
        }
      }
      for (const element of nextObserved) {
        if (!observedRef.current.has(element)) {
          observer.observe(element)
          observedRef.current.add(element)
        }
      }
    },
    [measure]
  )

  const scheduleRefSync = React.useCallback((): void => {
    if (syncScheduledRef.current) return
    syncScheduledRef.current = true

    queueMicrotask(() => {
      syncScheduledRef.current = false
      if (!mountedRef.current) return

      for (const key of itemProps.current.keys()) {
        if (!itemRefs.current.has(key)) itemProps.current.delete(key)
      }

      const currentKey = activeKeyRef.current
      if (currentKey === null) return

      const item = itemRefs.current.get(currentKey)
      if (!item) {
        activeKeyRef.current = null
        engagedRef.current = false
        syncObserved([])
        setEngaged(false)
        setInstant(true)
        setActiveKey(null)
        return
      }

      measure()
      const targets: Element[] = [item]
      if (item.offsetParent) targets.push(item.offsetParent)
      syncObserved(targets)
    })
  }, [measure, syncObserved])

  React.useLayoutEffect(() => {
    activeKeyRef.current = activeKey
    if (activeKey === null) {
      measuredKeyRef.current = null
      syncObserved([])
      return
    }

    const item = itemRefs.current.get(activeKey)
    if (!item) {
      measuredKeyRef.current = null
      syncObserved([])
      return
    }

    if (measuredKeyRef.current !== activeKey) {
      measure()
      measuredKeyRef.current = activeKey
    }
    const targets: Element[] = [item]
    if (item.offsetParent) targets.push(item.offsetParent)
    syncObserved(targets)
  }, [activeKey, measure, syncObserved])

  React.useEffect(() => {
    mountedRef.current = true
    const observed = observedRef.current
    return () => {
      mountedRef.current = false
      observerRef.current?.disconnect()
      observerRef.current = null
      observed.clear()
    }
  }, [])

  const clearHighlight = React.useCallback((): void => {
    engagedRef.current = false
    measuredKeyRef.current = null
    lastPointerTypeRef.current = null
    setEngaged(false)
    setInstant(true)
  }, [])

  const handleContainerBlur = React.useCallback<React.FocusEventHandler<HTMLElement>>((event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      engagedRef.current = false
      measuredKeyRef.current = null
      lastPointerTypeRef.current = null
      setEngaged(false)
      setInstant(true)
    }
  }, [])

  const handleContainerPointerLeave = React.useCallback<React.PointerEventHandler<HTMLElement>>(
    (event) => {
      if (event.pointerType === 'mouse') {
        clearHighlight()
      } else {
        lastPointerTypeRef.current = null
      }
    },
    [clearHighlight]
  )

  const highlight = React.useCallback((key: HighlightKey, forceInstant: boolean): void => {
    const item = itemRefs.current.get(key)
    if (!item) return

    if (activeKeyRef.current === key && engagedRef.current) return

    const reduced = isReducedMotion(item)
    // Snap immediately on first entry (false -> true) to avoid a ghost fly-in from top: 0
    // or a stale resting position, and on keyboard focus per frequency gating.
    const shouldBeInstant = reduced || forceInstant || !engagedRef.current
    const nextBox = { height: item.offsetHeight, top: item.offsetTop }

    activeKeyRef.current = key
    measuredKeyRef.current = key
    engagedRef.current = true
    setReducedMotion(reduced)
    setInstant(shouldBeInstant)
    setBox((currentBox) =>
      currentBox?.height === nextBox.height && currentBox.top === nextBox.top ? currentBox : nextBox
    )
    setActiveKey(key)
    setEngaged(true)
  }, [])

  const getItemProps = React.useCallback(
    (key: HighlightKey): GlidingHighlightItemProps<T> => {
      const existing = itemProps.current.get(key)
      if (existing) return existing

      const props: GlidingHighlightItemProps<T> = {
        onFocus: () => highlight(key, true),
        onMouseEnter: (event) => {
          // Synthetic mouseover events are used by keyboard-driven listboxes (aria-activedescendant).
          if (!event.nativeEvent.isTrusted) {
            highlight(key, true)
            return
          }
          // Suppress compatibility mouseenter events synthesized after touch or pen taps.
          if (lastPointerTypeRef.current !== null && lastPointerTypeRef.current !== 'mouse') return
          highlight(key, false)
        },
        onPointerEnter: (event) => {
          lastPointerTypeRef.current = event.pointerType
          if (event.pointerType !== 'mouse') return
          highlight(key, false)
        },
        ref: (item) => {
          if (item) {
            if (itemRefs.current.get(key) !== item) {
              itemRefs.current.set(key, item)
              scheduleRefSync()
            }
            itemProps.current.set(key, props)
          } else if (itemRefs.current.delete(key)) {
            scheduleRefSync()
          }
        }
      }
      itemProps.current.set(key, props)
      return props
    },
    [highlight, scheduleRefSync]
  )

  const containerProps = React.useMemo<GlidingHighlightContainerProps>(
    () => ({
      onBlur: handleContainerBlur,
      onMouseLeave: clearHighlight,
      onPointerLeave: handleContainerPointerLeave
    }),
    [clearHighlight, handleContainerBlur, handleContainerPointerLeave]
  )

  return {
    clearHighlight,
    containerProps,
    getItemProps,
    highlightProps: {
      'aria-hidden': true,
      'data-instant': instant ? 'true' : undefined,
      className: 'gliding-highlight-pill pointer-events-none absolute top-0',
      style: {
        height: box?.height ?? 0,
        opacity: box && engaged ? 1 : 0,
        transform: `translateY(${box?.top ?? 0}px)`,
        transition: reducedMotion ? 'none' : undefined,
        willChange: engaged && !reducedMotion ? 'transform, opacity' : undefined
      }
    }
  }
}

export {
  type GlidingHighlightContainerProps,
  type GlidingHighlightItemProps,
  type GlidingHighlightProps,
  type HighlightKey,
  type UseGlidingHighlightResult,
  useGlidingHighlight
}
