const SIDEBAR_WIDTH_STORAGE_KEY = 'mico:sidebar-width'

const SIDEBAR_RESIZE_BOUNDS = {
  collapseThreshold: 100,
  defaultWidth: 240,
  maxWidth: 320,
  minWidth: 180
} as const

function clampSidebarWidth(width: number): number {
  return Math.min(
    Math.max(Math.round(width), SIDEBAR_RESIZE_BOUNDS.minWidth),
    SIDEBAR_RESIZE_BOUNDS.maxWidth
  )
}

function readPersistedSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
    if (raw === null) return SIDEBAR_RESIZE_BOUNDS.defaultWidth
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return SIDEBAR_RESIZE_BOUNDS.defaultWidth
    return clampSidebarWidth(parsed)
  } catch {
    return SIDEBAR_RESIZE_BOUNDS.defaultWidth
  }
}

function writePersistedSidebarWidth(width: number): void {
  if (!Number.isFinite(width)) return
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)))
  } catch {
    // Ignore storage quota or restricted-environment exceptions.
  }
}

export {
  readPersistedSidebarWidth,
  SIDEBAR_RESIZE_BOUNDS,
  SIDEBAR_WIDTH_STORAGE_KEY,
  writePersistedSidebarWidth
}
