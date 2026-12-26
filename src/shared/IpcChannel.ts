export enum IpcChannel {
  Secrets_Manage = 'secrets:manage',
  Memory_Manage = 'memory:manage',
  Memory_Source = 'memory:source',
  SystemSettings_Manage = 'system-settings:manage',
  Preferences_Get = 'preferences:get',
  Preferences_Update = 'preferences:update',
  Preferences_MigrateLegacy = 'preferences:migrate-legacy',
  Preferences_Changed = 'preferences:changed',
  Tasks_Manage = 'tasks:manage',
  Tasks_Triggered = 'tasks:triggered',
  Tasks_RunningChanged = 'tasks:running-changed',
  Sessions_Diagnostics = 'sessions:diagnostics',
  Sessions_CacheDiagnostics = 'sessions:cache-diagnostics',
  /** Returns recent turn diagnostics and per-step context projection summaries. */
  Sessions_ContextProjections = 'sessions:context-projections',
  /** Returns the full redacted context projection assembled for one model step. */
  Sessions_ContextProjectionDetail = 'sessions:context-projection-detail',
  /** Reads a redacted, bounded preview of a CAS artifact handle for a session. */
  Sessions_ReadArtifactPreview = 'sessions:read-artifact-preview',
  /** Returns durable task graph, task progress, constraints, folds, and taint for one session. */
  Sessions_PlanState = 'sessions:plan-state',
  Sessions_Manage = 'sessions:manage',
  Sessions_ToolRecovery = 'sessions:tool-recovery',
  Mcp_List = 'mcp:list',
  Mcp_Discover = 'mcp:discover',
  Mcp_CancelDiscovery = 'mcp:cancel-discovery',
  Mcp_Save = 'mcp:save',
  Mcp_Remove = 'mcp:remove',
  /** Fetches curated built-in and online MCP marketplace presets plus detected local runtimes. */
  Mcp_Marketplace = 'mcp:marketplace',
  /** Disconnects and evicts a pooled MCP server session. */
  Mcp_Disconnect = 'mcp:disconnect',
  /** Returns all effective skills in a registered workspace for browsing. */
  Skills_List = 'skills:list',
  /** Reads the current SKILL.md for an exact skill ID in a registered workspace. */
  Skills_ReadDocument = 'skills:read-document',
  /** Returns metadata and disk availability for all skill source roots. */
  Skills_ListSources = 'skills:list-sources',
  /** Validates draft SKILL.md content against trust, lint, safety, and collision gates. */
  Skills_Validate = 'skills:validate',
  /** Creates or updates a skill under a writable workspace or user root. */
  Skills_Save = 'skills:save',
  /** Deletes a skill directory under a contained root. */
  Skills_Delete = 'skills:delete',
  /** Opens a skill source directory or reveals a SKILL.md file in the OS file manager. */
  Skills_OpenFolder = 'skills:open-folder',
  /** Opens a native file/folder picker to preview an imported SKILL.md before saving. */
  Skills_ImportFromDialog = 'skills:import-from-dialog',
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
  /** Persists orthogonal sandbox and approval execution modes for a session. */
  Sessions_SetExecutionModes = 'sessions:set-execution-modes',
  /** Notifies the renderer that a background title generation completed. */
  Sessions_TitleUpdated = 'sessions:title-updated',

  /** Lists persisted durable approval grants matching the requested scope filter. */
  Approvals_ListGrants = 'approvals:list-grants',
  /** Revokes one persistent approval grant by ID. */
  Approvals_RevokeGrant = 'approvals:revoke-grant',
  /** Bulk-revokes persistent approval grants matching the requested filter. */
  Approvals_RevokeAllGrants = 'approvals:revoke-all-grants',
  /** Returns live OS sandbox containment and egress network status. */
  Approvals_GetContainmentStatus = 'approvals:get-containment-status',
  /** Notifies subscribed renderers when persistent approval grants change. */
  Approvals_GrantsChanged = 'approvals:grants-changed',

  /** Lists live and persisted subagent runs for a session. */
  Agents_ListRuns = 'agents:list-runs',
  /** Returns one subagent run record, milestone events, and resumable history availability. */
  Agents_GetRunDetail = 'agents:get-run-detail',
  /** Steers a running subagent or sends a follow-up message. */
  Agents_Steer = 'agents:steer',
  /** Requests a running subagent to perform a final tool-free synthesis turn. */
  Agents_WrapUp = 'agents:wrap-up',
  /** Immediately aborts a running subagent, optionally discarding its worktree. */
  Agents_Abort = 'agents:abort',
  /** Resumes a settled subagent from its persisted full worker history. */
  Agents_Resume = 'agents:resume',
  /** Inspects a redacted unified diff of a subagent's isolated worktree. */
  Agents_WorktreeDiff = 'agents:worktree-diff',
  /** Executes a transactional merge of a subagent's worktree into the main workspace. */
  Agents_MergeWorktree = 'agents:merge-worktree',
  /** Discards a subagent's isolated worktree without modifying the main workspace. */
  Agents_DiscardWorktree = 'agents:discard-worktree',
  /** Streams coalesced subagent lifecycle, milestone, and delta events to the renderer. */
  Agents_Event = 'agents:event',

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
  /** Lists bounded workspace files and directories for a registered project. */
  Workspaces_ListFiles = 'workspaces:list-files',
  /** Reads a bounded redacted file preview inside a registered project workspace. */
  Workspaces_ReadFilePreview = 'workspaces:read-file-preview',
  /** Reads read-only git status entries for a registered project workspace. */
  Workspaces_GitChanges = 'workspaces:git-changes',
  /** Reads a bounded redacted unified git diff for one path inside a registered project. */
  Workspaces_GitFileDiff = 'workspaces:git-file-diff',
  /** Lists detected external terminals, editors, and the OS file manager. */
  Workspaces_ListExternalApps = 'workspaces:list-external-apps',
  /** Opens a workspace root or contained path in a detected external application. */
  Workspaces_OpenExternal = 'workspaces:open-external',

  /** Lists interactive terminal sessions for a registered workspace project. */
  Terminal_List = 'terminal:list',
  /** Spawns a new interactive terminal session in a registered workspace project. */
  Terminal_Create = 'terminal:create',
  /** Attaches to an existing terminal session and returns its buffered scrollback. */
  Terminal_Attach = 'terminal:attach',
  /** Sends raw input bytes to a running terminal session. */
  Terminal_Write = 'terminal:write',
  /** Updates the PTY window dimensions for a terminal session. */
  Terminal_Resize = 'terminal:resize',
  /** Terminates and removes a terminal session. */
  Terminal_Kill = 'terminal:kill',
  /** Restarts a terminal session in the same workspace directory and slot. */
  Terminal_Restart = 'terminal:restart',
  /** Streams batched terminal output and exit lifecycle events to the renderer. */
  Terminal_Event = 'terminal:event',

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
    memory: { manage: IpcChannel.Memory_Manage, source: IpcChannel.Memory_Source },
    systemSettings: { manage: IpcChannel.SystemSettings_Manage },
    appearance: {
      setPreference: IpcChannel.Appearance_SetPreference,
      getThemeState: IpcChannel.Appearance_GetThemeState,
      setThemePreferences: IpcChannel.Appearance_SetThemePreferences
    },
    approvals: {
      listGrants: IpcChannel.Approvals_ListGrants,
      revokeGrant: IpcChannel.Approvals_RevokeGrant,
      revokeAllGrants: IpcChannel.Approvals_RevokeAllGrants,
      getContainmentStatus: IpcChannel.Approvals_GetContainmentStatus
    },
    agents: {
      listRuns: IpcChannel.Agents_ListRuns,
      getRunDetail: IpcChannel.Agents_GetRunDetail,
      steer: IpcChannel.Agents_Steer,
      wrapUp: IpcChannel.Agents_WrapUp,
      abort: IpcChannel.Agents_Abort,
      resume: IpcChannel.Agents_Resume,
      worktreeDiff: IpcChannel.Agents_WorktreeDiff,
      mergeWorktree: IpcChannel.Agents_MergeWorktree,
      discardWorktree: IpcChannel.Agents_DiscardWorktree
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
      cancelDiscovery: IpcChannel.Mcp_CancelDiscovery,
      save: IpcChannel.Mcp_Save,
      remove: IpcChannel.Mcp_Remove,
      marketplace: IpcChannel.Mcp_Marketplace,
      disconnect: IpcChannel.Mcp_Disconnect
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
      contextProjections: IpcChannel.Sessions_ContextProjections,
      contextProjectionDetail: IpcChannel.Sessions_ContextProjectionDetail,
      readArtifactPreview: IpcChannel.Sessions_ReadArtifactPreview,
      planState: IpcChannel.Sessions_PlanState,
      manage: IpcChannel.Sessions_Manage,
      toolRecovery: IpcChannel.Sessions_ToolRecovery,
      compact: IpcChannel.Sessions_Compact,
      cancelCompact: IpcChannel.Sessions_CancelCompact,
      create: IpcChannel.Sessions_Create,
      delete: IpcChannel.Sessions_Delete,
      list: IpcChannel.Sessions_List,
      load: IpcChannel.Sessions_Load,
      followUps: IpcChannel.Sessions_FollowUps,
      rename: IpcChannel.Sessions_Rename,
      setThinkingEffort: IpcChannel.Sessions_SetThinkingEffort,
      setModelEntry: IpcChannel.Sessions_SetModelEntry,
      setExecutionModes: IpcChannel.Sessions_SetExecutionModes
    },
    skills: {
      list: IpcChannel.Skills_List,
      readDocument: IpcChannel.Skills_ReadDocument,
      listSources: IpcChannel.Skills_ListSources,
      validate: IpcChannel.Skills_Validate,
      save: IpcChannel.Skills_Save,
      delete: IpcChannel.Skills_Delete,
      openFolder: IpcChannel.Skills_OpenFolder,
      importFromDialog: IpcChannel.Skills_ImportFromDialog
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
      setDefault: IpcChannel.Workspaces_SetDefault,
      listFiles: IpcChannel.Workspaces_ListFiles,
      readFilePreview: IpcChannel.Workspaces_ReadFilePreview,
      gitChanges: IpcChannel.Workspaces_GitChanges,
      gitFileDiff: IpcChannel.Workspaces_GitFileDiff,
      listExternalApps: IpcChannel.Workspaces_ListExternalApps,
      openExternal: IpcChannel.Workspaces_OpenExternal
    },
    terminal: {
      list: IpcChannel.Terminal_List,
      create: IpcChannel.Terminal_Create,
      attach: IpcChannel.Terminal_Attach,
      write: IpcChannel.Terminal_Write,
      resize: IpcChannel.Terminal_Resize,
      kill: IpcChannel.Terminal_Kill,
      restart: IpcChannel.Terminal_Restart
    }
  },
  events: {
    preferences: {
      onChange: IpcChannel.Preferences_Changed
    },
    tasks: {
      onTriggered: IpcChannel.Tasks_Triggered,
      onRunningChanged: IpcChannel.Tasks_RunningChanged
    },
    appearance: {
      onThemeChange: IpcChannel.Appearance_ThemeChanged
    },
    approvals: {
      onGrantsChanged: IpcChannel.Approvals_GrantsChanged
    },
    agents: {
      onEvent: IpcChannel.Agents_Event
    },
    chat: {
      onTurnEvent: IpcChannel.Chat_TurnEvent
    },
    sessions: {
      onTitleUpdated: IpcChannel.Sessions_TitleUpdated
    },
    terminal: {
      onEvent: IpcChannel.Terminal_Event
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
