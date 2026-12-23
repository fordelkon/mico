import type { PreferencePatch, Preferences } from '@shared/ipc/schemas/preferences'
import { LegacyScheduledTaskSchema } from '@shared/ipc/schemas/tasks'
import * as React from 'react'
import * as z from 'zod'
import {
  readLegacyReadingHostMigration,
  stripLegacyReadingHostKeys
} from '@renderer/components/settings/appearances/reading-preferences'

const LEGACY_TASKS_STORAGE_KEY = 'mico.scheduled-tasks.v1'

type SectionKey = keyof Preferences
type SectionStatus = { pendingCount: number; error: string | undefined }
type StoreSnapshot = {
  preferences: Preferences | undefined
  loadStatus: 'idle' | 'loading' | 'loaded' | 'error'
  loadError: string | undefined
  sections: Record<SectionKey, SectionStatus>
}

function createInitialSections() {
  return {
    desktop: { pendingCount: 0, error: undefined },
    skills: { pendingCount: 0, error: undefined },
    agents: { pendingCount: 0, error: undefined },
    workspace: { pendingCount: 0, error: undefined }
  } satisfies Record<SectionKey, SectionStatus>
}

let store: StoreSnapshot = {
  preferences: undefined,
  loadStatus: 'idle',
  loadError: undefined,
  sections: createInitialSections()
}
let epoch = 0
let subscribed = false
let unsubscribeIpc: (() => void) | undefined
let pendingLoad: Promise<Preferences | undefined> | undefined
let migrationRun: Promise<void> | undefined

const sectionQueues = {
  desktop: Promise.resolve(),
  skills: Promise.resolve(),
  agents: Promise.resolve(),
  workspace: Promise.resolve()
} satisfies Record<SectionKey, Promise<void>>

const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function setStore(next: StoreSnapshot): void {
  store = next
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): StoreSnapshot {
  return store
}

function ensureSubscribed(): void {
  if (subscribed) return
  if (!window.api?.preferences?.onChange) return
  subscribed = true
  unsubscribeIpc = window.api.preferences.onChange((snapshot) => {
    epoch += 1
    setStore({
      ...store,
      preferences: snapshot,
      loadStatus: 'loaded',
      loadError: undefined
    })
  })
}

function fetchPreferences(force = false): Promise<Preferences | undefined> {
  if (!window.api?.preferences) {
    queueMicrotask(() => {
      setStore({
        ...store,
        loadStatus: 'error',
        loadError: 'Settings are unavailable. Restart Mico and try again.'
      })
    })
    return Promise.resolve(undefined)
  }
  ensureSubscribed()
  if (!force && store.preferences) return Promise.resolve(store.preferences)
  if (pendingLoad && !force) return pendingLoad

  const atEpoch = ++epoch
  setStore({
    ...store,
    loadStatus: 'loading',
    loadError: undefined
  })

  const request = window.api.preferences
    .get()
    .then(
      (snapshot) => {
        if (epoch === atEpoch || !store.preferences) {
          setStore({
            ...store,
            preferences: snapshot,
            loadStatus: 'loaded',
            loadError: undefined
          })
        }
        return store.preferences ?? snapshot
      },
      () => {
        if (epoch === atEpoch) {
          setStore({
            ...store,
            loadStatus: 'error',
            loadError: 'Could not load settings. Try again.'
          })
        }
        return undefined
      }
    )
    .finally(() => {
      if (pendingLoad === request) pendingLoad = undefined
    })
  pendingLoad = request
  return request
}

type SectionPatchValue<K extends SectionKey> = NonNullable<PreferencePatch[K]>
type SectionUpdater<K extends SectionKey> =
  SectionPatchValue<K> | ((current: Preferences[K]) => SectionPatchValue<K>)

function enqueueSectionPatch<K extends SectionKey>(
  section: K,
  updater: SectionUpdater<K>
): Promise<boolean> {
  if (!window.api?.preferences) {
    setStore({
      ...store,
      sections: {
        ...store.sections,
        [section]: {
          ...store.sections[section],
          error: 'Settings are unavailable. Restart Mico and try again.'
        }
      }
    })
    return Promise.resolve(false)
  }

  ensureSubscribed()
  setStore({
    ...store,
    sections: {
      ...store.sections,
      [section]: {
        pendingCount: store.sections[section].pendingCount + 1,
        error: undefined
      }
    }
  })

  const run = async (): Promise<boolean> => {
    try {
      const hydrated = store.preferences ?? (await fetchPreferences())
      if (!hydrated) {
        setStore({
          ...store,
          sections: {
            ...store.sections,
            [section]: {
              pendingCount: Math.max(0, store.sections[section].pendingCount - 1),
              error: 'Could not load settings before saving. Try again.'
            }
          }
        })
        return false
      }
      const currentSection = (store.preferences ?? hydrated)[section]
      const partial = updater instanceof Function ? updater(currentSection) : updater
      const atEpoch = ++epoch
      const payload: PreferencePatch = { [section]: partial }
      const saved = await window.api.preferences.update(payload)
      const nextPreferences = epoch === atEpoch ? saved : (store.preferences ?? saved)
      setStore({
        ...store,
        preferences: nextPreferences,
        loadStatus: 'loaded',
        loadError: undefined,
        sections: {
          ...store.sections,
          [section]: {
            pendingCount: Math.max(0, store.sections[section].pendingCount - 1),
            error: undefined
          }
        }
      })
      return true
    } catch {
      setStore({
        ...store,
        sections: {
          ...store.sections,
          [section]: {
            pendingCount: Math.max(0, store.sections[section].pendingCount - 1),
            error: 'Could not save settings. Review your changes and try again.'
          }
        }
      })
      return false
    }
  }

  const result = sectionQueues[section].then(run, run)
  sectionQueues[section] = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

/** Idempotently migrates legacy localStorage host preferences & scheduled tasks once per boot. */
function runLegacyStorageMigrations(): Promise<void> {
  if (migrationRun) return migrationRun
  migrationRun = (async () => {
    if (window.api?.preferences?.migrateLegacy) {
      const legacy = readLegacyReadingHostMigration()
      if (legacy.hasLegacyKeys) {
        const hasValues =
          legacy.payload.defaultPermissionMode !== undefined ||
          legacy.payload.thinkingDepth !== undefined
        try {
          if (hasValues) {
            const atEpoch = ++epoch
            const saved = await window.api.preferences.migrateLegacy(legacy.payload)
            if (epoch === atEpoch || !store.preferences) {
              setStore({
                ...store,
                preferences: saved,
                loadStatus: 'loaded',
                loadError: undefined
              })
            }
          }
          stripLegacyReadingHostKeys()
        } catch {
          // Leave legacy keys untouched for retry on next launch.
        }
      }
    }

    if (window.api?.tasks?.manage) {
      try {
        const raw = window.localStorage.getItem(LEGACY_TASKS_STORAGE_KEY)
        if (raw) {
          const parsed = z.array(LegacyScheduledTaskSchema).safeParse(JSON.parse(raw))
          if (parsed.success && parsed.data.length > 0) {
            await window.api.tasks.manage({ action: 'migrate-legacy', tasks: parsed.data })
          }
          window.localStorage.removeItem(LEGACY_TASKS_STORAGE_KEY)
        }
      } catch {
        // Leave legacy tasks untouched for retry on next launch.
      }
    }
  })()
  return migrationRun
}

function usePreferences<K extends SectionKey>(section: K) {
  const snapshot = React.useSyncExternalStore(subscribe, getSnapshot)

  React.useEffect(() => {
    if (!snapshot.preferences && snapshot.loadStatus === 'idle') {
      void fetchPreferences()
    } else if (!subscribed && window.api?.preferences) {
      ensureSubscribed()
    }
  }, [snapshot.loadStatus, snapshot.preferences])

  const reload = React.useCallback(() => {
    void fetchPreferences(true)
  }, [])

  const patch = React.useCallback(
    (updater: SectionUpdater<K>): Promise<boolean> => enqueueSectionPatch(section, updater),
    [section]
  )

  const update = React.useCallback(
    (next: Preferences[K]): Promise<boolean> => enqueueSectionPatch(section, next),
    [section]
  )

  const sectionState = snapshot.sections[section]
  return {
    value: snapshot.preferences?.[section],
    saving: sectionState.pendingCount > 0,
    error: sectionState.error ?? snapshot.loadError,
    patch,
    update,
    reload
  }
}

/** Test-only seam to isolate store state across Vitest cases without vi.mock. */
function __resetPreferencesStoreForTests(): void {
  unsubscribeIpc?.()
  unsubscribeIpc = undefined
  subscribed = false
  pendingLoad = undefined
  migrationRun = undefined
  epoch = 0
  sectionQueues.desktop = Promise.resolve()
  sectionQueues.skills = Promise.resolve()
  sectionQueues.agents = Promise.resolve()
  sectionQueues.workspace = Promise.resolve()
  store = {
    preferences: undefined,
    loadStatus: 'idle',
    loadError: undefined,
    sections: createInitialSections()
  }
  emit()
}

export {
  __resetPreferencesStoreForTests,
  runLegacyStorageMigrations,
  usePreferences,
  type SectionPatchValue,
  type SectionUpdater
}
