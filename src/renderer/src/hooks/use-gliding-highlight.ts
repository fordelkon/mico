import * as React from 'react'

type HighlightBox = { height: number; top: number }
type HighlightKey = number | string

type GlidingHighlightItemProps<T extends HTMLElement> = {
  onFocus: React.FocusEventHandler<T>
  onMouseEnter: React.MouseEventHandler<T>
  ref: React.RefCallback<T>
}

type GlidingHighlightContainerProps = {
  onBlur: React.FocusEventHandler<HTMLElement>
  onMouseLeave: () => void
}

type GlidingHighlightProps = {
  'aria-hidden': true
  className: string
  style: React.CSSProperties
}

type UseGlidingHighlightResult<T extends HTMLElement> = {
  clearHighlight: () => void
  containerProps: GlidingHighlightContainerProps
  getItemProps: (key: HighlightKey) => GlidingHighlightItemProps<T>
  highlightProps: GlidingHighlightProps
}

function useGlidingHighlight<T extends HTMLElement>(): UseGlidingHighlightResult<T> {
  const itemRefs = React.useRef(new Map<HighlightKey, T>())
  const itemProps = React.useRef(new Map<HighlightKey, GlidingHighlightItemProps<T>>())
  const activeKeyRef = React.useRef<HighlightKey | null>(null)
  const observerRef = React.useRef<ResizeObserver | null>(null)
  const observedRef = React.useRef(new Set<Element>())
  const mountedRef = React.useRef(false)
  const syncScheduledRef = React.useRef(false)
  const [box, setBox] = React.useState<HighlightBox | null>(null)
  const [activeKey, setActiveKey] = React.useState<HighlightKey | null>(null)
  const [engaged, setEngaged] = React.useState(false)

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
        syncObserved([])
        setEngaged(false)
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
      syncObserved([])
      return
    }

    const item = itemRefs.current.get(activeKey)
    if (!item) {
      syncObserved([])
      return
    }

    measure()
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
    setEngaged(false)
  }, [])

  const handleContainerBlur = React.useCallback<React.FocusEventHandler<HTMLElement>>((event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setEngaged(false)
    }
  }, [])

  const highlight = React.useCallback((key: HighlightKey): void => {
    if (!itemRefs.current.get(key)) return

    activeKeyRef.current = key
    setActiveKey(key)
    setEngaged(true)
  }, [])

  const getItemProps = React.useCallback(
    (key: HighlightKey): GlidingHighlightItemProps<T> => {
      const existing = itemProps.current.get(key)
      if (existing) return existing

      const props: GlidingHighlightItemProps<T> = {
        onFocus: () => highlight(key),
        onMouseEnter: () => highlight(key),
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
      onMouseLeave: clearHighlight
    }),
    [clearHighlight, handleContainerBlur]
  )

  return {
    clearHighlight,
    containerProps,
    getItemProps,
    highlightProps: {
      'aria-hidden': true,
      className:
        'pointer-events-none absolute top-0 will-change-[transform,height,opacity] transition-[transform_var(--list-highlight-motion-duration)_var(--list-highlight-motion-easing),height_var(--list-highlight-motion-duration)_var(--list-highlight-motion-easing),opacity_var(--list-highlight-fade-duration)_ease] motion-reduce:transition-none motion-reduce:will-change-auto',
      style: {
        height: box?.height ?? 0,
        opacity: box && engaged ? 1 : 0,
        transform: `translateY(${box?.top ?? 0}px)`
      }
    }
  }
}

export {
  type GlidingHighlightContainerProps,
  type GlidingHighlightItemProps,
  type HighlightKey,
  useGlidingHighlight
}
