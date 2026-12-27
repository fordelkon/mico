import * as React from 'react'

const MOBILE_QUERY = '(max-width: 767px)'

let cachedMql: MediaQueryList | null = null
let cachedMatchMedia: Window['matchMedia'] | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function getMediaQueryList(): MediaQueryList | null {
  if (!('window' in globalThis) || !window.matchMedia) return null
  if (!cachedMql || cachedMatchMedia !== window.matchMedia) {
    if (cachedMql && listeners.size > 0) {
      cachedMql.removeEventListener('change', emit)
    }
    cachedMatchMedia = window.matchMedia
    cachedMql = window.matchMedia(MOBILE_QUERY)
    if (listeners.size > 0) {
      cachedMql.addEventListener('change', emit)
    }
  }
  return cachedMql
}

function subscribe(listener: () => void): () => void {
  const mql = getMediaQueryList()
  if (!mql) return () => undefined
  const wasEmpty = listeners.size === 0
  listeners.add(listener)
  if (wasEmpty) {
    mql.addEventListener('change', emit)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      mql.removeEventListener('change', emit)
    }
  }
}

function getSnapshot(): boolean {
  return getMediaQueryList()?.matches ?? false
}

function getServerSnapshot(): boolean {
  return false
}

export function useIsMobile(): boolean {
  return React.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
