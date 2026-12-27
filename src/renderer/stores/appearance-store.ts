import { getDesktopApi } from '@renderer/api'
import type { Appearance, AppearancePreference } from '@shared/data/schemas/preference'
import type { ThemePreferences, ThemeState } from '@shared/data/schemas/theme'
import type { AppearanceAPI } from '@shared/ipc/contracts'
import { isThemePresetId, type ThemePresetId } from '@shared/theme/theme-registry'
import * as React from 'react'

const LAST_APPEARANCE_STORAGE_KEY = 'mico:last-appearance'
const LAST_THEME_PRESET_STORAGE_KEY = 'mico:last-theme-preset'
const DEFAULT_PREHEAT_TIMEOUT_MS = 1_500

const defaultTheme: ThemeState = {
  activeThemePreset: 'mico-default',
  appearance: 'light',
  appearancePreference: 'system',
  codeThemeDark: 'auto',
  codeThemeLight: 'auto',
  shikiThemes: { dark: 'github-dark', light: 'github-light' },
  themePresetDark: 'mico-default',
  themePresetLight: 'mico-default'
}

type AppearanceStoreSnapshot = {
  readonly appearance: Appearance
  readonly preference: AppearancePreference
  readonly theme: ThemeState
  readonly error: string | null
}

function readInitialAppearance(): Appearance {
  try {
    const stored = globalThis.window?.localStorage?.getItem(LAST_APPEARANCE_STORAGE_KEY)
    if (stored === 'dark' || stored === 'light') return stored
  } catch {
    // Ignore restricted or unavailable storage in sandboxed/test environments.
  }

  try {
    return globalThis.window?.matchMedia?.('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light'
  } catch {
    return 'light'
  }
}

function readInitialThemePreset(): ThemePresetId {
  try {
    const stored = globalThis.window?.localStorage?.getItem(LAST_THEME_PRESET_STORAGE_KEY)
    if (stored && isThemePresetId(stored)) return stored
  } catch {
    // Ignore restricted or unavailable storage in sandboxed/test environments.
  }

  return defaultTheme.activeThemePreset
}

function persistLastAppearance(appearance: Appearance, activeThemePreset: ThemePresetId): void {
  try {
    globalThis.window?.localStorage?.setItem(LAST_APPEARANCE_STORAGE_KEY, appearance)
    globalThis.window?.localStorage?.setItem(LAST_THEME_PRESET_STORAGE_KEY, activeThemePreset)
  } catch {
    // Ignore restricted or unavailable storage.
  }
}

function createInitialSnapshot(): AppearanceStoreSnapshot {
  const appearance = readInitialAppearance()
  const activeThemePreset = readInitialThemePreset()
  const theme: ThemeState = {
    ...defaultTheme,
    activeThemePreset,
    appearance
  }
  return {
    appearance: theme.appearance,
    preference: theme.appearancePreference,
    theme,
    error: null
  }
}

/** Applies the active appearance attributes and `.dark` class onto the root document element. */
function applyThemeToDocument(
  theme: ThemeState = snapshot.theme,
  root: HTMLElement | null = globalThis.document?.documentElement ?? null
): void {
  if (!root) return
  root.dataset.appearance = theme.appearance
  root.dataset.themePreset = theme.activeThemePreset
  root.classList.toggle('dark', theme.appearance === 'dark')
  root.style.colorScheme = theme.appearance
}

let snapshot: AppearanceStoreSnapshot = createInitialSnapshot()
let revision = 0
let unsubscribeTheme: (() => void) | undefined
let subscribedApi: AppearanceAPI | undefined
let activeConnections = 0
let preheatedForApi: AppearanceAPI | undefined
let preheatPromise: Promise<void> | undefined

const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function setSnapshot(next: AppearanceStoreSnapshot): void {
  if (
    snapshot.appearance === next.appearance &&
    snapshot.preference === next.preference &&
    snapshot.theme === next.theme &&
    snapshot.error === next.error
  ) {
    return
  }
  snapshot = next
  emit()
}

function commitTheme(nextTheme: ThemeState, clearError = false): void {
  persistLastAppearance(nextTheme.appearance, nextTheme.activeThemePreset)
  applyThemeToDocument(nextTheme)
  setSnapshot({
    appearance: nextTheme.appearance,
    preference: nextTheme.appearancePreference,
    theme: nextTheme,
    error: clearError ? null : snapshot.error
  })
}

function subscribeAppearance(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getAppearanceSnapshot(): AppearanceStoreSnapshot {
  return snapshot
}

function detachSubscription(): void {
  unsubscribeTheme?.()
  unsubscribeTheme = undefined
  subscribedApi = undefined
}

function subscribeAndFetch(api: AppearanceAPI): Promise<void> {
  detachSubscription()
  const initialRevision = ++revision
  if (snapshot.error !== null) {
    setSnapshot({ ...snapshot, error: null })
  }

  // Subscribe before the initial read completes so a concurrent main-process update is not lost.
  subscribedApi = api
  unsubscribeTheme = api.onThemeChange((nextTheme) => {
    revision += 1
    commitTheme(nextTheme, true)
  })

  return api.getThemeState().then(
    (nextTheme) => {
      if (revision === initialRevision) {
        commitTheme(nextTheme, true)
      }
    },
    () => {
      if (revision === initialRevision) {
        setSnapshot({
          ...snapshot,
          error: 'Could not load appearance settings.'
        })
      }
    }
  )
}

function hasAppearanceSyncApi(api: AppearanceAPI | undefined): api is AppearanceAPI {
  return api !== undefined && Boolean(api.getThemeState) && Boolean(api.onThemeChange)
}

/**
 * Preheats appearance before React mounts (L1 boot) with a bounded timeout so
 * first paint uses the persisted theme while never blocking window startup.
 */
function preheatAppearance(timeoutMs = DEFAULT_PREHEAT_TIMEOUT_MS): Promise<void> {
  applyThemeToDocument(snapshot.theme)
  const api = getDesktopApi()?.appearance
  if (!hasAppearanceSyncApi(api)) {
    return Promise.resolve()
  }
  if (preheatPromise && preheatedForApi === api) {
    return preheatPromise
  }

  preheatedForApi = api
  const fetchPromise = subscribeAndFetch(api)

  const run = new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      globalThis.clearTimeout(timerId)
      applyThemeToDocument(snapshot.theme)
      resolve()
    }
    const timerId = globalThis.setTimeout(finish, timeoutMs)
    void fetchPromise.then(finish, finish)
  }).finally(() => {
    if (preheatPromise === run) {
      preheatPromise = undefined
    }
  })

  preheatPromise = run
  return run
}

/**
 * Connects mounted UI trees to live main-process theme updates, reusing a
 * preheated boot subscription when available and detaching cleanly on unmount.
 */
function connectAppearanceSync(): () => void {
  activeConnections += 1
  const api = getDesktopApi()?.appearance
  if (hasAppearanceSyncApi(api)) {
    if (preheatedForApi === api && subscribedApi === api && unsubscribeTheme) {
      preheatedForApi = undefined
    } else if (activeConnections === 1 || subscribedApi !== api || !unsubscribeTheme) {
      void subscribeAndFetch(api)
    }
  }

  let active = true
  return () => {
    if (!active) return
    active = false
    activeConnections = Math.max(0, activeConnections - 1)
    if (activeConnections === 0) {
      revision += 1
      detachSubscription()
      preheatedForApi = undefined
    }
  }
}

async function saveTheme(commit: (api: AppearanceAPI) => Promise<ThemeState>): Promise<void> {
  const api = getDesktopApi()?.appearance
  if (!api) {
    setSnapshot({
      ...snapshot,
      error: 'Could not save appearance settings. Try again.'
    })
    return
  }

  const atRevision = ++revision
  try {
    const nextTheme = await commit(api)
    if (revision !== atRevision) return
    commitTheme(nextTheme, true)
  } catch {
    if (revision === atRevision) {
      setSnapshot({
        ...snapshot,
        error: 'Could not save appearance settings. Try again.'
      })
    }
  }
}

function setAppearancePreference(nextPreference: AppearancePreference): Promise<void> {
  return saveTheme((api) => api.setPreference(nextPreference))
}

function setThemePreferences(nextPreferences: ThemePreferences): Promise<void> {
  return saveTheme((api) => api.setThemePreferences(nextPreferences))
}

function useAppearanceState(): AppearanceStoreSnapshot {
  return React.useSyncExternalStore(subscribeAppearance, getAppearanceSnapshot)
}

/** Test-only seam to isolate appearance store state across Vitest cases without vi.mock. */
function resetAppearanceStoreForTests(): void {
  detachSubscription()
  activeConnections = 0
  preheatedForApi = undefined
  preheatPromise = undefined
  revision = 0
  snapshot = createInitialSnapshot()
  emit()
}

export {
  type AppearanceStoreSnapshot,
  applyThemeToDocument,
  connectAppearanceSync,
  DEFAULT_PREHEAT_TIMEOUT_MS,
  defaultTheme,
  getAppearanceSnapshot,
  LAST_APPEARANCE_STORAGE_KEY,
  LAST_THEME_PRESET_STORAGE_KEY,
  preheatAppearance,
  resetAppearanceStoreForTests,
  setAppearancePreference,
  setThemePreferences,
  subscribeAppearance,
  useAppearanceState
}
