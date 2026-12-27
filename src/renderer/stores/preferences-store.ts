import { getDesktopApi } from '@renderer/api'
import type {
  LegacyPreferencesMigration,
  PreferencePatch,
  Preferences
} from '@shared/ipc/schemas/preferences'
import * as React from 'react'

type SectionKey = keyof Preferences
type LoadStatus = 'idle' | 'loading' | 'loaded' | 'error'
type SectionStatus = {
  readonly pendingCount: number
  readonly error: string | undefined
}

type SectionSliceSnapshot<K extends SectionKey> = {
  readonly value: Preferences[K] | undefined
  readonly saving: boolean
  readonly error: string | undefined
}

type SectionSlices = {
  [K in SectionKey]: SectionSliceSnapshot<K>
}

type SectionListenerMap = {
  [K in SectionKey]: Set<() => void>
}

type StoreSnapshot = {
  readonly preferences: Preferences | undefined
  readonly loadStatus: LoadStatus
  readonly loadError: string | undefined
  readonly sections: Record<SectionKey, SectionStatus>
}

type PreferenceJsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly PreferenceJsonValue[]
  | { readonly [key: string]: PreferenceJsonValue }

type SectionPatchValue<K extends SectionKey> = NonNullable<PreferencePatch[K]>
type SectionUpdater<K extends SectionKey> =
  SectionPatchValue<K> | ((current: Preferences[K]) => SectionPatchValue<K>)

function isPreferenceRecord(
  value: PreferenceJsonValue
): value is { readonly [key: string]: PreferenceJsonValue } {
  return (
    value !== null &&
    value !== undefined &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  )
}

function arePreferenceValuesEqual(left: PreferenceJsonValue, right: PreferenceJsonValue): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!arePreferenceValuesEqual(left[index], right[index])) return false
    }
    return true
  }
  if (isPreferenceRecord(left) && isPreferenceRecord(right)) {
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined)
    const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key)) return false
      if (!arePreferenceValuesEqual(left[key], right[key])) return false
    }
    return true
  }
  return false
}

type ReconciledSection<K extends SectionKey> = {
  readonly slice: SectionSliceSnapshot<K>
  readonly changed: boolean
}

function createInitialSections() {
  return {
    desktop: { pendingCount: 0, error: undefined },
    skills: { pendingCount: 0, error: undefined },
    agents: { pendingCount: 0, error: undefined },
    workspace: { pendingCount: 0, error: undefined }
  } satisfies Record<SectionKey, SectionStatus>
}

function createInitialSlices(): SectionSlices {
  return {
    desktop: { value: undefined, saving: false, error: undefined },
    skills: { value: undefined, saving: false, error: undefined },
    agents: { value: undefined, saving: false, error: undefined },
    workspace: { value: undefined, saving: false, error: undefined }
  }
}

let store: StoreSnapshot = {
  preferences: undefined,
  loadStatus: 'idle',
  loadError: undefined,
  sections: createInitialSections()
}
let sectionSlices: SectionSlices = createInitialSlices()
let epoch = 0
let subscribed = false
let unsubscribeIpc: (() => void) | undefined
let pendingLoad: Promise<Preferences | undefined> | undefined

const sectionQueues = {
  desktop: Promise.resolve(),
  skills: Promise.resolve(),
  agents: Promise.resolve(),
  workspace: Promise.resolve()
} satisfies Record<SectionKey, Promise<void>>

const sectionListeners: SectionListenerMap = {
  desktop: new Set(),
  skills: new Set(),
  agents: new Set(),
  workspace: new Set()
}

function emitSection(section: SectionKey): void {
  for (const listener of Array.from(sectionListeners[section])) {
    if (sectionListeners[section].has(listener)) {
      listener()
    }
  }
}

function reconcileSectionSlice<K extends SectionKey>(
  section: K,
  prevSlice: SectionSliceSnapshot<K>,
  prevPreferences: Preferences | undefined,
  nextPreferences: Preferences | undefined,
  nextSections: Record<SectionKey, SectionStatus>,
  nextLoadError: string | undefined
): ReconciledSection<K> {
  const prevValue = prevPreferences?.[section]
  const rawNextValue = nextPreferences?.[section]
  const stabilizedValue =
    prevValue !== undefined &&
    rawNextValue !== undefined &&
    arePreferenceValuesEqual(prevValue, rawNextValue)
      ? prevValue
      : rawNextValue

  const nextSaving = nextSections[section].pendingCount > 0
  const nextError = nextSections[section].error ?? nextLoadError

  if (
    prevSlice.value === stabilizedValue &&
    prevSlice.saving === nextSaving &&
    prevSlice.error === nextError
  ) {
    return { slice: prevSlice, changed: false }
  }

  return {
    slice: {
      value: stabilizedValue,
      saving: nextSaving,
      error: nextError
    },
    changed: true
  }
}

function setStore(next: StoreSnapshot): void {
  const prevPreferences = store.preferences
  const desktop = reconcileSectionSlice(
    'desktop',
    sectionSlices.desktop,
    prevPreferences,
    next.preferences,
    next.sections,
    next.loadError
  )
  const skills = reconcileSectionSlice(
    'skills',
    sectionSlices.skills,
    prevPreferences,
    next.preferences,
    next.sections,
    next.loadError
  )
  const agents = reconcileSectionSlice(
    'agents',
    sectionSlices.agents,
    prevPreferences,
    next.preferences,
    next.sections,
    next.loadError
  )
  const workspace = reconcileSectionSlice(
    'workspace',
    sectionSlices.workspace,
    prevPreferences,
    next.preferences,
    next.sections,
    next.loadError
  )

  if (desktop.changed || skills.changed || agents.changed || workspace.changed) {
    sectionSlices = {
      desktop: desktop.slice,
      skills: skills.slice,
      agents: agents.slice,
      workspace: workspace.slice
    }
  }

  const normalizedPreferences: Preferences | undefined = next.preferences
    ? {
        desktop: desktop.slice.value ?? next.preferences.desktop,
        skills: skills.slice.value ?? next.preferences.skills,
        agents: agents.slice.value ?? next.preferences.agents,
        workspace: workspace.slice.value ?? next.preferences.workspace
      }
    : undefined

  store = {
    ...next,
    preferences: normalizedPreferences
  }

  if (desktop.changed) emitSection('desktop')
  if (skills.changed) emitSection('skills')
  if (agents.changed) emitSection('agents')
  if (workspace.changed) emitSection('workspace')
}

function subscribePreferenceSection<K extends SectionKey>(
  section: K,
  listener: () => void
): () => void {
  sectionListeners[section].add(listener)
  return () => {
    sectionListeners[section].delete(listener)
  }
}

function getPreferenceSectionSnapshot<K extends SectionKey>(section: K): SectionSliceSnapshot<K> {
  return sectionSlices[section]
}

function ensureSubscribed(): void {
  if (subscribed) return
  const onChange = getDesktopApi()?.preferences?.onChange
  if (!onChange) return
  subscribed = true
  unsubscribeIpc = onChange((snapshot) => {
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
  const preferencesApi = getDesktopApi()?.preferences
  if (!preferencesApi) {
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

  const request = preferencesApi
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

function ensurePreferencesLoaded(): void {
  if (!store.preferences && store.loadStatus === 'idle') {
    void fetchPreferences()
  } else if (!subscribed && getDesktopApi()?.preferences) {
    ensureSubscribed()
  }
}

function enqueueSectionPatch<K extends SectionKey>(
  section: K,
  updater: SectionUpdater<K>
): Promise<boolean> {
  const preferencesApi = getDesktopApi()?.preferences
  if (!preferencesApi) {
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
      const saved = await preferencesApi.update(payload)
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

async function migrateLegacyPreferences(
  payload: LegacyPreferencesMigration
): Promise<Preferences | undefined> {
  const migrateApi = getDesktopApi()?.preferences?.migrateLegacy
  if (!migrateApi) return undefined
  ensureSubscribed()
  const atEpoch = ++epoch
  const saved = await migrateApi(payload)
  if (epoch === atEpoch || !store.preferences) {
    setStore({
      ...store,
      preferences: saved,
      loadStatus: 'loaded',
      loadError: undefined
    })
  }
  return store.preferences ?? saved
}

function usePreferences<K extends SectionKey>(section: K) {
  const subscribeSection = React.useCallback(
    (listener: () => void) => subscribePreferenceSection(section, listener),
    [section]
  )
  const getSectionSnapshot = React.useCallback(
    () => getPreferenceSectionSnapshot(section),
    [section]
  )
  const slice = React.useSyncExternalStore(subscribeSection, getSectionSnapshot)

  React.useEffect(() => {
    ensurePreferencesLoaded()
  }, [slice.value])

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

  return React.useMemo(
    () => ({
      value: slice.value,
      saving: slice.saving,
      error: slice.error,
      patch,
      update,
      reload
    }),
    [slice.value, slice.saving, slice.error, patch, update, reload]
  )
}

/** Test-only seam to isolate preference store state across Vitest cases without vi.mock. */
function resetPreferencesStoreForTests(): void {
  unsubscribeIpc?.()
  unsubscribeIpc = undefined
  subscribed = false
  pendingLoad = undefined
  epoch = 0
  sectionQueues.desktop = Promise.resolve()
  sectionQueues.skills = Promise.resolve()
  sectionQueues.agents = Promise.resolve()
  sectionQueues.workspace = Promise.resolve()
  sectionSlices = createInitialSlices()
  store = {
    preferences: undefined,
    loadStatus: 'idle',
    loadError: undefined,
    sections: createInitialSections()
  }
  emitSection('desktop')
  emitSection('skills')
  emitSection('agents')
  emitSection('workspace')
}

export {
  enqueueSectionPatch,
  fetchPreferences,
  getPreferenceSectionSnapshot,
  migrateLegacyPreferences,
  resetPreferencesStoreForTests,
  type SectionKey,
  type SectionPatchValue,
  type SectionSliceSnapshot,
  type SectionUpdater,
  subscribePreferenceSection,
  usePreferences
}
