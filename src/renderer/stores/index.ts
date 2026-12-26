export {
  type AppearanceStoreSnapshot,
  applyThemeToDocument,
  connectAppearanceSync,
  DEFAULT_PREHEAT_TIMEOUT_MS,
  defaultTheme,
  getAppearanceSnapshot,
  LAST_APPEARANCE_STORAGE_KEY,
  preheatAppearance,
  resetAppearanceStoreForTests,
  setAppearancePreference,
  setThemePreferences,
  subscribeAppearance,
  useAppearanceState
} from './appearance-store'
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
} from './preferences-store'
export {
  getProjectRunningTerminalCount,
  getProjectTerminalSessions,
  getTerminalSessionStatus,
  refreshProjectTerminals,
  removeTerminalSession,
  resetTerminalStoreForTests,
  subscribeProjectTerminals,
  subscribeTerminalEvents,
  subscribeTerminalSession,
  syncProjectTerminals,
  type TerminalEventListener,
  upsertTerminalSession,
  useProjectRunningTerminalCount,
  useProjectTerminalSessions,
  useTerminalSessionStatus
} from './terminal-store'
export {
  getWorkspaceCatalogSnapshot,
  loadWorkspaces,
  refreshWorkspaces,
  resetWorkspaceStoreForTests,
  setWorkspaceCatalog,
  subscribeWorkspaceCatalog,
  useWorkspaceCatalog,
  type WorkspaceCatalogSnapshot,
  type WorkspaceCatalogStatus
} from './workspace-store'
