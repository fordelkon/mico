const SIDEBAR_WIDTH_STORAGE_KEY = 'mico:sidebar-width'
const DEFAULT_SIDEBAR_WIDTH = 240

// 208px leaves >= 30px of draggable titlebar blank space between macOS traffic lights (80px)
// and the sidebar toolbar (width - 98px) while aligning with 8px keyboard resize steps from 240px.
const SIDEBAR_RESIZE_BOUNDS = {
  collapseThreshold: 100,
  defaultWidth: DEFAULT_SIDEBAR_WIDTH,
  maxWidth: 320,
  minWidth: 208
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
  DEFAULT_SIDEBAR_WIDTH,
  readPersistedSidebarWidth,
  SIDEBAR_RESIZE_BOUNDS,
  SIDEBAR_WIDTH_STORAGE_KEY,
  writePersistedSidebarWidth
}
