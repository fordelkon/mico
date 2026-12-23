export enum IpcChannel {
  Secrets_Manage = 'secrets:manage',
  Memory_Manage = 'memory:manage',
  SystemSettings_Manage = 'system-settings:manage',
  Preferences_Get = 'preferences:get',
  Preferences_Update = 'preferences:update',
  Preferences_MigrateLegacy = 'preferences:migrate-legacy',
  Preferences_Changed = 'preferences:changed',
  Tasks_Manage = 'tasks:manage',
  Tasks_Triggered = 'tasks:triggered',
  Sessions_Diagnostics = 'sessions:diagnostics',
  Sessions_CacheDiagnostics = 'sessions:cache-diagnostics',
  Mcp_List = 'mcp:list',
  Mcp_Discover = 'mcp:discover',
  Mcp_Save = 'mcp:save',
  Mcp_Remove = 'mcp:remove',
  /** Returns all effective skills in a registered workspace for browsing. */
  Skills_List = 'skills:list',
  /** Reads the current SKILL.md for an exact skill ID in a registered workspace. */
  Skills_ReadDocument = 'skills:read-document',
  /** Persists a new appearance preference. */
  Appearance_SetPreference = 'appearance:set-preference',
  /** Returns the complete persisted and resolved theme state. */
  Appearance_GetThemeState = 'appearance:get-theme-state',
  /** Persists all independent light and dark theme selections. */
  Appearance_SetThemePreferences = 'appearance:set-theme-preferences',
  /** Notifies the renderer that the complete resolved theme state changed. */
  Appearance_ThemeChanged = 'appearance:theme-changed',

  /** Opens the native picker for supported code and text documents. */
  Attachments_PickCodeDocuments = 'attachments:pick-code-documents',

  /** Cancels a turn owned by the invoking renderer. */
  Chat_AbortTurn = 'chat:abort-turn',
  /** Submit a correction for one running request. */
  Chat_SteerTurn = 'chat:steer-turn',
  /** Recover correction receipts after local cancellation or lost delivery. */
  Chat_ListSteering = 'chat:list-steering',
  /** Streams a turn lifecycle event to its owning renderer. */
  Chat_TurnEvent = 'chat:turn-event',
  /** Returns the session model's reasoning capabilities, or the global selection when no session is specified. */
  Chat_GetCapabilities = 'chat:get-capabilities',
  /** Returns user-invocable skills in a registered workspace project. */
  Chat_GetSkillCatalog = 'chat:get-skill-catalog',
  /** Starts a turn owned by the invoking renderer. */
  Chat_StartTurn = 'chat:start-turn',
  /** Answers a pending tool approval owned by the invoking renderer. */
  Chat_RespondToPermission = 'chat:respond-to-permission',

  /** Creates a persisted session before its first message. */
  Sessions_Create = 'sessions:create',
  /** Permanently removes a session and its runtime records. */
  Sessions_Delete = 'sessions:delete',
  /** Starts a manual conversation summary owned by the invoking renderer. */
  Sessions_Compact = 'sessions:compact',
  /** Cancels the running conversation summary owned by the invoking renderer. */
  Sessions_CancelCompact = 'sessions:cancel-compaction',
  /** Returns session summaries. */
  Sessions_List = 'sessions:list',
  /** Returns one session's visible persisted transcript. */
  Sessions_Load = 'sessions:load',
  Sessions_FollowUps = 'sessions:follow-ups',
  /** Changes a session title. */
  Sessions_Rename = 'sessions:rename',
  /** Persists the requested thinking effort for a session. */
  Sessions_SetThinkingEffort = 'sessions:set-thinking-effort',
  /** Persists the selected model entry for a session without changing the global selection. */
  Sessions_SetModelEntry = 'sessions:set-model-entry',
  /** Notifies the renderer that a background title generation completed. */
  Sessions_TitleUpdated = 'sessions:title-updated',

  /** Opens the native directory picker and registers the chosen project. */
  Workspaces_AddFromDialog = 'workspaces:add-from-dialog',
  /** Archives a project without invalidating historical session snapshots. */
  Workspaces_Archive = 'workspaces:archive',
  /** Returns projects available to new chats. */
  Workspaces_List = 'workspaces:list',
  /** Changes a project's display name without changing its path. */
  Workspaces_Rename = 'workspaces:rename',
  /** Changes the project used by future new chats. */
  Workspaces_SetDefault = 'workspaces:set-default',
  /** Reveals an active workspace directory in the operating system file manager. */
  Workspaces_Reveal = 'workspaces:reveal',

  /** Adds a model entry to the provider library. */
  Providers_AddModel = 'providers:add-model',
  /** Discovers models exposed by a provider endpoint. */
  Providers_DiscoverModels = 'providers:discover-models',
  /** Returns the complete persisted provider-library snapshot. */
  Providers_GetLibrary = 'providers:get-library',
  /** Replaces one provider's discovered model entries. */
  Providers_SyncModels = 'providers:sync-models',
  /** Persists the complete provider-library snapshot atomically. */
  Providers_SaveLibrary = 'providers:save-library',
  /** Requests that the renderer persist a pending provider-library snapshot before closing. */
  Providers_FlushDraft = 'providers:flush-draft',
  /** Acknowledges that the requested provider-library draft flush completed. */
  Providers_DraftFlushed = 'providers:draft-flushed',
  /** Verifies connectivity for a model through a provider endpoint. */
  Providers_TestModel = 'providers:test-model',

  /** Closes the main application window. */
  WindowControls_Close = 'window-controls:close',
  /** Notifies the renderer that fullscreen state changed. */
  WindowControls_FullscreenChanged = 'window-controls:fullscreen-changed',
  /** Notifies the renderer that native window focus changed. */
  WindowControls_FocusChanged = 'window-controls:focus-changed',
  /** Returns whether the main window has native focus. */
  WindowControls_IsFocused = 'window-controls:is-focused',
  /** Returns whether the main window is fullscreen. */
  WindowControls_IsFullscreen = 'window-controls:is-fullscreen',
  /** Returns whether the main window is maximized. */
  WindowControls_IsMaximized = 'window-controls:is-maximized',
  /** Maximizes the main application window. */
  WindowControls_Maximize = 'window-controls:maximize',
  /** Notifies the renderer that maximized state changed. */
  WindowControls_MaximizedChanged = 'window-controls:maximized-changed',
  /** Minimizes the main application window. */
  WindowControls_Minimize = 'window-controls:minimize',
  /** Toggles fullscreen state for the main application window. */
  WindowControls_ToggleFullscreen = 'window-controls:toggle-fullscreen',
  /** Restores the main application window from maximized state. */
  WindowControls_Unmaximize = 'window-controls:unmaximize'
}

/**
 * Pure-JS IPC manifest mapping every renderer `window.api.<domain>.<method>`
 * entry to its `IpcChannel`. Shared by preload (runtime without Zod) and
 * `src/shared/ipc/contracts.ts` (compile-time exhaustiveness and API types).
 */
export const ipcManifest = {
  invoke: {
    preferences: {
      get: IpcChannel.Preferences_Get,
      update: IpcChannel.Preferences_Update,
      migrateLegacy: IpcChannel.Preferences_MigrateLegacy
    },
    tasks: { manage: IpcChannel.Tasks_Manage },
    secrets: { manage: IpcChannel.Secrets_Manage },
    memory: { manage: IpcChannel.Memory_Manage },
    systemSettings: { manage: IpcChannel.SystemSettings_Manage },
    appearance: {
      setPreference: IpcChannel.Appearance_SetPreference,
      getThemeState: IpcChannel.Appearance_GetThemeState,
      setThemePreferences: IpcChannel.Appearance_SetThemePreferences
    },
    attachments: {
      pickCodeDocuments: IpcChannel.Attachments_PickCodeDocuments
    },
    chat: {
      steerTurn: IpcChannel.Chat_SteerTurn,
      listSteering: IpcChannel.Chat_ListSteering,
      getCapabilities: IpcChannel.Chat_GetCapabilities,
      getSkillCatalog: IpcChannel.Chat_GetSkillCatalog,
      startTurn: IpcChannel.Chat_StartTurn,
      abortTurn: IpcChannel.Chat_AbortTurn,
      respondToPermission: IpcChannel.Chat_RespondToPermission
    },
    mcp: {
      list: IpcChannel.Mcp_List,
      discover: IpcChannel.Mcp_Discover,
      save: IpcChannel.Mcp_Save,
      remove: IpcChannel.Mcp_Remove
    },
    providers: {
      addModel: IpcChannel.Providers_AddModel,
      discoverModels: IpcChannel.Providers_DiscoverModels,
      getLibrary: IpcChannel.Providers_GetLibrary,
      saveLibrary: IpcChannel.Providers_SaveLibrary,
      syncModels: IpcChannel.Providers_SyncModels,
      testModel: IpcChannel.Providers_TestModel
    },
    sessions: {
      diagnostics: IpcChannel.Sessions_Diagnostics,
      cacheDiagnostics: IpcChannel.Sessions_CacheDiagnostics,
      compact: IpcChannel.Sessions_Compact,
      cancelCompact: IpcChannel.Sessions_CancelCompact,
      create: IpcChannel.Sessions_Create,
      delete: IpcChannel.Sessions_Delete,
      list: IpcChannel.Sessions_List,
      load: IpcChannel.Sessions_Load,
      followUps: IpcChannel.Sessions_FollowUps,
      rename: IpcChannel.Sessions_Rename,
      setThinkingEffort: IpcChannel.Sessions_SetThinkingEffort,
      setModelEntry: IpcChannel.Sessions_SetModelEntry
    },
    skills: {
      list: IpcChannel.Skills_List,
      readDocument: IpcChannel.Skills_ReadDocument
    },
    windowControls: {
      close: IpcChannel.WindowControls_Close,
      isFocused: IpcChannel.WindowControls_IsFocused,
      isFullScreen: IpcChannel.WindowControls_IsFullscreen,
      isMaximized: IpcChannel.WindowControls_IsMaximized,
      maximize: IpcChannel.WindowControls_Maximize,
      minimize: IpcChannel.WindowControls_Minimize,
      toggleFullScreen: IpcChannel.WindowControls_ToggleFullscreen,
      unmaximize: IpcChannel.WindowControls_Unmaximize
    },
    workspaces: {
      addFromDialog: IpcChannel.Workspaces_AddFromDialog,
      archive: IpcChannel.Workspaces_Archive,
      list: IpcChannel.Workspaces_List,
      rename: IpcChannel.Workspaces_Rename,
      reveal: IpcChannel.Workspaces_Reveal,
      setDefault: IpcChannel.Workspaces_SetDefault
    }
  },
  events: {
    preferences: {
      onChange: IpcChannel.Preferences_Changed
    },
    tasks: {
      onTriggered: IpcChannel.Tasks_Triggered
    },
    appearance: {
      onThemeChange: IpcChannel.Appearance_ThemeChanged
    },
    chat: {
      onTurnEvent: IpcChannel.Chat_TurnEvent
    },
    sessions: {
      onTitleUpdated: IpcChannel.Sessions_TitleUpdated
    },
    windowControls: {
      onFocusChange: IpcChannel.WindowControls_FocusChanged,
      onFullScreenChange: IpcChannel.WindowControls_FullscreenChanged,
      onMaximizedChange: IpcChannel.WindowControls_MaximizedChanged
    }
  },
  ackEvents: {
    windowControls: {
      onProviderDraftFlush: {
        request: IpcChannel.Providers_FlushDraft,
        ack: IpcChannel.Providers_DraftFlushed
      }
    }
  }
} as const
