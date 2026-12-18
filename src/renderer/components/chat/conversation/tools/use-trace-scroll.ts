import * as React from 'react'

/** Follow a growing detail pane until its reader scrolls away from the end. */
export function useTraceScroll(enabled: boolean, contentKey?: string) {
  const viewportRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const following = React.useRef(true)
  const wasEnabledRef = React.useRef(false)

  const follow = React.useCallback(() => {
    const viewport = viewportRef.current
    if (viewport && viewport.clientHeight > 0 && following.current) {
      viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    }
  }, [])

  React.useLayoutEffect(() => {
    const justFinished = wasEnabledRef.current && !enabled
    wasEnabledRef.current = enabled
    if (enabled || justFinished) {
      follow()
    }
  }, [contentKey, enabled, follow])

  React.useLayoutEffect(() => {
    if (!enabled) return
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!viewport || !content) return
    const observer = new ResizeObserver(follow)
    observer.observe(viewport)
    observer.observe(content)
    return () => observer.disconnect()
  }, [enabled, follow])

  const onScroll = React.useCallback((event: React.UIEvent<HTMLDivElement>): void => {
    const viewport = event.currentTarget
    if (viewport.clientHeight > 0) {
      following.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 4
    }
  }, [])

  return { contentRef, viewportRef, onScroll }
}
