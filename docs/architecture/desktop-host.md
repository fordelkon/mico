# Desktop Host

[简体中文](desktop-host.zh-CN.md) · [Architecture hub](README.md)

The desktop host composes Mico's Electron main process, isolated preload bridge, and React renderer around the environment-neutral workspace packages. It owns application startup and ordered shutdown, schema-validated IPC, provider library persistence, registered workspaces, renderer chat state, composer drafts, follow-up queues, live turn steering, display assembly, `/context` inspection, run diagnostics, and theme synchronization.

For sibling subsystems, see [Design Principles](../design.md), [Layered Harness](layered-harness.md), [Session Runtime](session-runtime.md), [Storage and Durability](storage-and-durability.md), [Context and Memory](context-and-memory.md), [Tools, Skills, and MCP](tools-skills-mcp.md), [Provider Protocols](provider-protocols.md), and [Evaluation and Verification](evaluation-and-verification.md). Key decisions live in [ADR-001](../adr/001-typed-ipc-boundary.md), [ADR-003](../adr/003-layered-agent-host.md), [ADR-006](../adr/006-side-effect-governance.md), and [ADR-009](../adr/009-formal-tla-protocol-verification.md).

## Process Lifecycle and IPC

```mermaid
flowchart LR
  subgraph Renderer["Renderer Process (React)"]
    UI["Chat Workspace, Composer, ContextReport, AppearanceProvider"]
    Hooks["@renderer/hooks/chat & ElectronChatTransport"]
    LibUI["ProviderLibraryProvider & useAutosaveQueue"]
  end

  subgraph Preload["Preload Bridge (No Zod)"]
    Bridge["window.api via createDesktopApi(ipcManifest)"]
  end

  subgraph Main["Main Process (Electron)"]
    IPC["registerInvokeChannels & sendIpcEvent (Zod)"]
    Gate["RendererSenderGate & ToolApprovals"]
    Services["Models, Workspaces, McpServers, Memories, SessionHost"]
    Chrome["MainWindow, SystemTray, AppearancePreferences, lifecycle.ts"]
    DBs["SQLite (sessions, providers, memory, catalog) & JsonDocument"]
  end

  UI --> Hooks
  UI --> LibUI
  Hooks --> Bridge
  LibUI --> Bridge
  Bridge -->|"IPC invoke / push / ack"| IPC
  IPC --> Gate
  IPC --> Services
  IPC --> Chrome
  Gate --> Services
  Services --> DBs
  Chrome --> DBs
```

### Ordered Startup

[`src/main/main.ts`](../../src/main/main.ts) optionally redirects `app.getPath('userData')` when `MICO_USER_DATA_DIR` is set (enabling isolated E2E and manual instances alongside an installed app) and claims `app.requestSingleInstanceLock()` before registering process crash/console diagnostics (`watchDiagnostics`) and running `createMainServices()` inside `app.whenReady()`.

Services initialize in strict dependency order:

1. `registerProviderDraftFlush()` ([`provider-draft-flush.ts`](../../src/main/desktop/provider-draft-flush.ts)) registers the `Providers_DraftFlushed` acknowledgement listener before any window exists so no renderer flush can race an unregistered channel.
2. [`AppearancePreferences`](../../src/main/desktop/appearance-preferences.ts) is constructed and [`PreferencesStore.open`](../../src/main/desktop/preferences.ts) loads `settings.json`.
3. [`SessionDatabase`](../../src/main/data/sessions/database.ts) (`sessions.db`) and [`CatalogDatabase`](../../src/main/data/catalog/database.ts) (`catalog.db`) are constructed; [`SystemSettings`](../../src/main/ipc/system-settings.ts) initializes `network.json` and exposes `providerDependencies` (network timeout configuration) to [`Models`](../../src/main/ai/models/models.ts).
4. `appearancePreferences.initialize()`, `models.initialize()` (`providers.db`), `sessionDatabase.initialize()`, and `catalogDatabase.initialize()` complete asynchronously.
5. [`CatalogStore`](../../src/main/data/catalog/catalog-store.ts) wraps `CatalogDatabase`; [`Workspaces`](../../src/main/ai/workspace/workspaces.ts) and [`McpServers`](../../src/main/ai/mcp/servers.ts) are constructed with `catalogStore` and initialized.
6. [`Memories`](../../src/main/ai/memory/memories.ts) initializes `memory.db` under `<userData>/memory`.
7. [`SessionHost`](../../src/main/ai/session/session-host.ts) wires `CodingAgent`, `SqliteSessionStore`, `ToolApprovals`, `models`, `memories`, `mcp`, and live preference readers (auto-compaction threshold, background compaction/title models, agent/workspace policy). Immediately after construction, `sessionHost.sessions.recoverInterruptedRuns()` settles any runs interrupted by a prior crash (see [Storage and Durability](storage-and-durability.md)).
8. [`MainWindow`](../../src/main/desktop/main-window.ts) and [`SystemTray`](../../src/main/desktop/tray.ts) initialize (using `appearancePreferences.getWindowBackgroundColor()` to avoid startup flash), followed by `startApp()` calling [`registerIpc`](../../src/main/ipc/register.ts) and attaching `app.on('activate')` and `second-instance` focus handlers.

A startup failure shows a native dialog and exits. An unknown SQLite migration requires a compatible application version or an isolated directory. The app leaves the existing data in place. Both SQLite and Windows ConPTY ship native binaries, which the install check loads without rebuilding them for one Electron ABI.

### Ordered Shutdown and Window Closing

[`registerAppQuitHandler`](../../src/main/desktop/lifecycle.ts) intercepts Electron's `before-quit` event once, optionally shows a native confirmation dialog when `preferences.get().desktop.confirmQuit` is enabled, and runs a deterministic drain before resuming `app.quit()`:

1. Await `startup` completion so partial initialization cannot race disposal.
2. Call `tray.beginQuit()` (preventing tray hide interception) and `sessionHost.agent.beginShutdown()` (closing turn admission and stopping active compactions).
3. Start `mcp.close()` concurrently while calling `mainWindow.prepareToQuit()`, which requests a bounded provider draft flush (`Providers_FlushDraft` -> `Providers_DraftFlushed`, timeout `DRAFT_FLUSH_TIMEOUT_MS = 1_000` ms) and marks the window ID as ready to bypass the close-time draft gate.
4. In nested `finally` blocks, await `sessionHost.agent.drain()` (aborting turns and waiting for in-flight settlements), await `mcp.close()`, then dispose resources in fixed order:
   `sessionHost.agent.dispose()` -> `models.close()` (`providers.db`) -> `memories.close()` (`memory.db`) -> `catalogDatabase.close()` (`catalog.db`) -> `sessionDatabase.close()` (`sessions.db`) -> `tray.dispose()`.

Window closing ([`registerWindowClosingHandlers`](../../src/main/desktop/lifecycle.ts)) hides the window without stopping active turns when `closeToTray` is enabled and `tray.shouldKeepWindowOpen()` is true; otherwise it flushes provider drafts before closing the window. Shutdown guarantees are bounded:

- Timed-out execution callbacks cannot write to closed storage.
- A provider draft-flush acknowledgement only indicates the save attempt settled (including a failed save) and does not guarantee durability.
- Forced OS termination (`SIGKILL`, power loss) can bypass graceful shutdown.

### Typed IPC Boundary and Sender Teardown

Every cross-process operation is declared once across [`src/shared/IpcChannel.ts`](../../src/shared/IpcChannel.ts) (`ipcManifest`) and [`src/shared/ipc/contracts.ts`](../../src/shared/ipc/contracts.ts) (`DesktopApi`, `invokeContracts`, `eventContracts`).

- **Preload bridge**: [`createDesktopApi`](../../src/preload/desktop-api.ts) (exposed as `window.api` in [`src/preload/index.ts`](../../src/preload/index.ts)) derives every invoke method, push-event subscription, and ack-event handler directly from the pure-JS `ipcManifest`, normalizes `platform` (`darwin` | `win32` | `linux`), and never loads Zod or exposes a generic Electron transport bridge.
- **Main validation template**: [`registerInvokeChannels`](../../src/main/ipc/define-channel.ts) wraps every `InvokeChannel` behind a single trust-and-schema template: `getCallingWindow` verifies `event.senderFrame === event.sender.mainFrame` and `mainWindow.isTrustedRendererUrl(url)` before Zod parses raw input; handler outputs are Zod-validated before returning. [`sendIpcEvent`](../../src/main/ipc/define-channel.ts) checks `!sender.isDestroyed()` and validates push payloads before calling `sender.send()`, dropping malformed events rather than throwing into native listeners.
- **Atomic JSON persistence**: Desktop settings (`settings.json`, `preferences.json`, `network.json`, `workspace-projects.json`) use [`JsonDocument`](../../src/main/data/atomic-json.ts), which serializes mutations in a promise chain against the latest committed snapshot and writes via a POSIX `0o600` sibling temporary file + `rename()`. Failed writes leave the committed snapshot unchanged; atomic replacement is an internal persistence detail and does not promise power-loss durability.
- **Sender liveness and window-scoped approvals**: [`RendererSenderGate`](../../src/main/ipc/renderer-sender-gate.ts) attaches `'render-process-gone'`, main-frame cross-document `'did-start-navigation'`, and `'destroyed'` listeners once per sender to abort that window's active turns (`abortAllTurns`) and cancel its compactions (`cancelCompaction`), while checking frame liveness before emitting turn events. [`ToolApprovals`](../../src/main/ai/session/approvals.ts) binds every pending approval to its requesting window's `ownerId`, fails closed if event delivery throws, and rejects responses from non-owning windows. The combined sender/approval/turn-settlement state machine is formally verified by [`ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla).

## Models and Provider Library

Provider configuration and model catalogs span SQLite persistence in main and a reconciled autosave store in the renderer. For wire protocols, request negotiation, and adapter internals, see [Provider Protocols](provider-protocols.md).

### `ProviderDatabase` and Main-Process Resolution

- **`ProviderDatabase`** ([`src/main/data/providers/database.ts`](../../src/main/data/providers/database.ts)): Opens `providers.db` via `SqliteDatabase` with Drizzle ORM over three tables (`providers`, `provider_models`, `provider_library_state`) and five ordered migrations (`0001_initial_provider_library` through `0005_model_parameters` in [`migrations.ts`](../../src/main/data/providers/migrations.ts)). Initialization seeds the built-in `ollama` row and singleton `provider_library_state` row (`id = 1`) and removes legacy `providers.json`.
- **Library queries** ([`src/main/ai/models/provider-library.ts`](../../src/main/ai/models/provider-library.ts)): `findEnabledModel` resolves either a specific `modelEntryId` or the global `selectedModelId` in a single join requiring both the model and its provider to be enabled. `replaceLibrary` atomically replaces rows and sanitizes stale `selectedProviderId` / `selectedModelId` references when entries are removed. `syncProviderModels` reconciles discovered model lists in a transaction (clearing `selectedModelId` if the active model disappeared), and `addProviderModel` inserts manual entries at the front of the inactive list.
- **`Models`** ([`src/main/ai/models/models.ts`](../../src/main/ai/models/models.ts)):
  - `resolveForSession(storedProfile)` falls back to the global selection only when `storedProfile === null`; a stored profile whose model or provider is missing or disabled throws `ModelSelectionError` instead of silently rerouting.
  - `resolveBackgroundModel(entryId)` resolves configured compaction and title models without altering session state.
  - `resolveForProfile(profile)` locks retries to the original execution profile by checking `modelEntryId`, `providerId`, `modelId`, and the SHA-256 `configurationDigest` of the API-key-stripped configuration (`toProfile`). Changed model or endpoint configuration blocks recovery until restored.
  - `testModel` proves end-to-end connectivity by consuming a complete provider stream.
- **`ProviderCache`** ([`src/main/ai/models/provider-cache.ts`](../../src/main/ai/models/provider-cache.ts)): Maintains an LRU cache (`MAX_CACHED_PROVIDERS = 32`) keyed by the SHA-256 digest of [`canonicalJson`](../../src/main/data/canonical-json.ts) over the **full** `ChatProviderConfiguration` (including `apiKey` and headers). Rotating credentials therefore instantiates a fresh provider adapter even though the sanitized retry `configurationDigest` remains valid.

### Renderer `ProviderLibraryProvider` Save Queue and Reconciliation

[`ProviderLibraryProvider`](../../src/renderer/components/providers/provider-library.tsx) and [`useAutosaveQueue`](../../src/renderer/components/providers/use-autosave-queue.ts) own valid provider drafts in the renderer:

- **Single serialized autosave queue**: Field edits update `libraryRef` synchronously and schedule a 150 ms debounced whole-library save (`saveQueue`). Each edit advances a monotonic revision counter; a save absorbs main's selection sanitization only when its revision is still current, so stale saves never clobber newer edits.
- **Draft retention and commit draining**: Incomplete form text stays in component form state and never replaces valid persisted values. `commitProviderDrafts()` (also wired to `window.api.windowControls.onProviderDraftFlush`) drains edits made during an in-flight save. Failed saves keep `hasUnsaved` dirty and retain the draft for retry while surfacing `saveError`.
- **Structural serialization and remote catalog reconciliation**: Catalog and model-selection actions (`addCustomProvider`, `removeCustomProvider`, `toggleModel`, `updateModel`, `selectModel`, `addModel`, `syncModels`) reserve a slot on `structuralQueue` before awaiting draft commits. Remote catalog mutations (`addModel`, `syncModels`) mark `hasUnreconciledModels` and reconcile authoritative `models` and `selectedModelId` via `getLibrary()` while keeping concurrent local provider-field edits intact. If reconciliation fails, subsequent whole-library saves stay blocked until a later commit successfully retries the read. `selectModel` and `updateModel` flush immediately so a fast composer send always sees the persisted selection.

## Workspaces and Project Catalog

[`Workspaces`](../../src/main/ai/workspace/workspaces.ts) owns the registered project catalog and mediates renderer skill browsing without letting renderer IPC pick arbitrary filesystem paths.

- **Registered projects**: Stored via `JsonDocument` in `<userData>/workspace-projects.json` (`version: 1`, `defaultProjectId`, and `projects[]` with `archivedAt`). Initialization ensures `<userData>/workspaces/default` exists and registers it as the initial default project (`id: 'default'`). `addProject` resolves the selected directory with `realpath()` and verifies `stat.isDirectory()`, unarchiving an existing matching root or creating a new entry. `archiveProject` refuses to archive the current `defaultProjectId`. All workspace and skill IPC channels accept only registered `projectId` values resolved in main.
- **`CatalogStore` indexing mirror**: [`CatalogDatabase`](../../src/main/data/catalog/database.ts) (`catalog.db`) and [`CatalogStore`](../../src/main/data/catalog/catalog-store.ts) maintain a SQLite MVCC revision-tracked (`catalog_revisions` for `'skills'` and `'mcp'`) + FTS5 index (`skill_entries`, `skills_fts`, `mcp_servers`, `mcp_tools`, `mcp_tools_fts`) with positive/negative description splitting and camelCase/snake_case identifier expansion. Both `Workspaces.skillCatalog(projectId)` and `Workspaces.skillSettingsCatalog(projectId)` mirror discovered metadata into `CatalogStore.syncSkills(projectId, ...)`. See [Storage and Durability](storage-and-durability.md) for table schemas and [Tools, Skills, and MCP](tools-skills-mcp.md) for hybrid search, trust grading, and containment rules.
- **Skill browsing fallback and document reads**:
  - `Chat_GetSkillCatalog` (`Workspaces.skillCatalog`) applies user `skillPreferences` to produce the composer `$` invocation catalog.
  - `Skills_List` (`Workspaces.skillSettingsCatalog`) omits composer preference filtering so Settings displays all effective skills, including those unavailable for direct `$` invocation. [`useSkillsCatalog`](../../src/renderer/components/settings/skills/use-skills-catalog.ts) follows the active workspace and falls back to the default project or first available project when the active workspace is unavailable.
  - `Skills_ReadDocument` (`Workspaces.readSkillDocument(projectId, skillId)`) constructs a fresh workspace snapshot and resolves an exact catalog `skillId` under canonical containment, returning source metadata and Markdown body without granting model/user invocation permission or arbitrary filesystem access.

### Editing skills and browsing files

- The skill editor writes only to project or user `.agents/skills`. Other sources support editing a copy. The form preserves unrelated YAML fields. Renaming moves the folder with its resources. Deleting removes `SKILL.md` and removes the parent directory only when empty.
- Importing a Markdown file includes only that document. Importing a folder previews `SKILL.md` and snapshots supporting files in main, up to 16 MiB and 512 entries. The importer skips `.git`, rejects links and special files, and binds the preview token to its project. A subsequent preview replaces the previous snapshot.
- [Files](../../src/renderer/components/chat/workspace-dock/files-tab.tsx) starts with up to 600 entries through depth 6 (root children are depth 0). If this tree is incomplete, search and **Touched** send filters to main. Main searches deeper folders and applies the 600-entry limit to matching files. Both views skip ignored directories and symlinks.
- The **Plan** tab requires a saved session. **Changes** counts completed edits and writes, distinguishing new files from replacements. The Windows terminal uses PowerShell in ConPTY via `node-pty` and forwards viewport dimensions to the console.
- Scheduled read-only tasks with no explicit project run in the default workspace at execution time. **Run now** reports skipped runs when another task is already running.

### Session controls

The branch button opens [Session controls](../../src/renderer/components/chat/conversation/session-controls.tsx). Main validates each [action](../../src/shared/ipc/schemas/session-actions.ts) against the current session and branch before changing state.

- **Branches** forks at the current head, inheriting the prefix of accepted history, active constraints and task graph. Switching clears the runtime cache and reloads the transcript. Branches share workspace files and model settings. Clear queued follow-ups and reconcile uncertain tool results before switching.
- **Plan** adds, replaces and revokes constraints, and reverts stored folds. Subsequent turns read the updated branch state.
- **Goals** runs one user-initiated, read-only research attempt at a time. The check matches literal text in the final report. A passing receipt verifies only that text check. Restart recovery never starts a new model request.
- **Permissions** shows the last 100 decisions across the session, including their source and redacted rationale, and supports tool reconciliation. Pending reviews are mirrored to the durable approval store with their arguments. Dismissing a reminder after interruption cancels the pending review. A retry needs fresh authorization.

**Settings → Permissions → Model approvals** is off by default. If enabled, only eligible operations enter the two-stage classifier. Its context includes retained user intents on the active branch and its inherited prefix, up to 24 visible tool decisions, workspace and operation details. Historical intents without a known run stay on the original branch. Scheduled work and research goals bypass automatic approval. Classifier model usage appears separately in the Runs view.

The Agents page provides opt-in QuickJS programs and role delegation under default tool access. Research workers can use separate model selections and shared token and failure limits. The MCP defaults control whether a marketplace lookup may use the online registry.

## Renderer Chat and Composer

### Chat State Boundary and Transport

Product UI accesses chat state exclusively through [`@renderer/hooks/chat`](../../src/renderer/hooks/chat/index.ts). The [`architecture/process-imports`](../../scripts/lint/architecture.mjs) lint rule restricts `@ai-sdk/react` imports to `src/renderer/hooks/chat/` and `src/renderer/services/ai-transport/*.test.ts`.

| Owner | Path | Responsibility |
| --- | --- | --- |
| `useChatWorkspaceState` | [`use-chat-workspace.ts`](../../src/renderer/hooks/chat/use-chat-workspace.ts) | Composes conversation list, active session, response controls, compactions, title relay, and awaitable `renameConversation` / `deleteConversation` (failures preserve rename drafts or restore rows with retry guidance). |
| `useChatSessions` | [`use-chat-sessions.ts`](../../src/renderer/hooks/chat/use-chat-sessions.ts) | Owns mutable per-conversation `ChatSession` records (SDK `Chat`, `ElectronChatTransport`, `FollowUpQueue`, `TurnSteering`, `PendingApprovalStore`, recovery state, context measurements) and exposes stripped `ChatSessionView` snapshots. |
| `ElectronChatTransport` | [`electron-chat-transport.ts`](../../src/renderer/services/ai-transport/electron-chat-transport.ts) | Bridges AI SDK `ChatTransport` to `window.api.chat`, batches text deltas (16 ms / 4 KiB), dispatches status/approval/steering/context-measurement callbacks, and enforces durable cancellation gates (`awaitCancellation`, `retryCancellation`). Sending and deletion wait for main's durable cancellation acknowledgement rather than an early SDK ready state. |
| `useChatActivity` | [`use-chat-activity.ts`](../../src/renderer/hooks/chat/use-chat-activity.ts) | Tracks per-conversation response (`respondingConversationIds`) and compaction (`compactingConversationIds`, `ChatCompactionState`) maps so background responses continue uninterrupted when switching conversations. |
| `useConversationTranscript` & `usePendingApprovals` | [`conversation-transcript.ts`](../../src/renderer/hooks/chat/conversation-transcript.ts), [`pending-approvals.ts`](../../src/renderer/hooks/chat/pending-approvals.ts) | Accept a branded `WeakMap`-backed `ConversationTranscriptSource`. `useConversationTranscript` owns throttled message reads and `toUiMessages` restoration (preserving exact `data-skill-invocation`, `data-document`, `data-steering`, and `tool-trace` parts); `usePendingApprovals` subscribes independently to the per-session FIFO approval queue without scanning messages. |

### Active Session Activation and First-Send Background Isolation

[`useActiveSession`](../../src/renderer/hooks/chat/use-active-session.ts) enforces revision-gated navigation ownership:

- Session activation checks a monotonic revision so slow loads only apply to the latest navigation intent.
- Selecting a registered sidebar project opens the new-chat surface bound to that project while preserving the shared `'new-chat'` composer draft; sidebar disclosure controls only toggle conversation history visibility.
- Selecting a saved conversation restores that conversation and its bound workspace. Request configuration (`modelEntryId`, `thinkingEffort`, `permissionMode`) comes from the sending session; capability refreshes (`refreshCapabilities`) and selection normalization belong to active session ownership, including when the composer switches models.
- First-send session creation captures the draft's project and request selections before persistence. If the user navigates to another session or new chat while the session is being created, the accepted turn runs in the background (`queueFirstMessage`) instead of pulling focus back to the newly created session.
- If the explicitly selected project disappears, sending waits for the user to choose an available workspace. The first admitted step supplies the model entry for an unbound session. Later global model changes leave this selection intact.
- A completed scheduled task adds its chat to the sidebar. Its notification opens the chat only on request. Loading a saved session also adopts any missing sidebar entry.

### Composer Drafts

Draft ownership is encapsulated in [`src/renderer/components/chat/composer/draft/`](../../src/renderer/components/chat/composer/draft/composer-drafts.ts), keeping menu, focus, and visual rendering in the composer component:

- **In-memory isolation**: Drafts live in renderer memory for the application run, keyed by conversation and branch. New-chat project selections share the `'new-chat'` draft.
- **Admission failures**: An `admissionRejected` error means no durable turn was created. The composer restores its text, paste tokens and attachments to that chat. **Switch drafts** preserves subsequent edits if a new draft already exists. A failure after admission keeps the recorded prompt in the transcript.
- **Capture-before-send**: `submitDraft` captures the draft key, content identities (`text`, `documents`, `pasteTokens`), and dispatch callbacks before asynchronous work. Accepted sends clear only a matching captured draft (`acceptDraft`); failures retain the draft and record `sendError`.
- **Paste labels and native undo/redo**: [`createComposerDraftEditor`](../../src/renderer/components/chat/composer/draft/composer-draft-editor.ts) publishes `ComposerPasteToken` metadata before executing the native textarea edit and rolls back metadata if the native edit is refused. Text observation (`observe`) reconciles visible labels across edits without taking ownership of native browser undo/redo. Sending and copying expand captured payloads (including skill arguments and their length validation). Damaged labels retain their payload and block sending until repaired or removed; complete orphan labels cannot send without original text.
- **Unified projection**: [`projectComposerDraft`](../../src/renderer/components/chat/composer/draft/composer-draft-model.ts) produces one sorted, non-overlapping token projection (`command`, `skill`, `paste`) so built-in command identity (`/compact`, `/context`) stays consistent across recognition, completion, and submission.

### Display Assembly and Tool Presentation

The approval card shows each proposed edit and its replacement scope. A session rule that exceeds its display limits is omitted without suppressing the one-time decision. Users may send a reason with **Deny**.

For interrupted operations, **Review tool outcome** shows one unresolved call at a time with a bounded, redacted preview of the requested arguments. The user verifies the result separately, selects an outcome and records evidence. Confirmation checks the exact pending call and updates the [tool ledger](storage-and-durability.md). A retry always requires a separate user action.

[`TurnDisplayAssembler`](../../packages/coding-agent/src/presentation/display.ts) filters live `UIMessageChunk` streams, enforces `DEFAULT_MAX_ASSISTANT_TEXT_CHARS` (256 KiB) consistently across live deltas, persisted assistant text, and interrupted `restore()`, and preserves the exact interleaving of reasoning, text, tool observations, and `data-steering` markers through completion or cancellation. Display truncation never alters provider replay. Shared tool presentation ([`tool-trace-presentation.ts`](../../packages/coding-agent/src/presentation/tool-trace-presentation.ts), capped at `TOOL_TRACE_PRESENTATION_MAX_BYTES = 64 KiB`) owns environment-neutral summary facts, while renderer views own icons and running/completed/disclosure projections.

### 8-Bucket `/context` Inspection (`ContextReport`)

For every admitted logical provider step, main emits a request-scoped `ContextMeasurement` (`policyId: 'unicode-heuristic-v1'`, [`context-measurement.ts`](../../packages/coding-agent/src/contracts/context-measurement.ts)), and the renderer retains the latest measurement per conversation. [`ContextReport`](../../src/renderer/components/chat/conversation/context-report.tsx) renders the `/context` command inline using all **eight** content-free `ContextTokenBreakdown` buckets:

1. `systemAndTools` (with an expandable per-tool token list from `toolDefinitions`)
2. `workspaceGuidance`
3. `skillsAndMcpCatalog`
4. `recalledMemory`
5. `compactionCheckpoint`
6. `conversationText`
7. `toolObservations`
8. `reasoning`

Alongside the bar and bucket rows, `ContextReport` displays output reservation (`contextWindow - budget`), free input space, optional `cacheHitRate`, `shortenedToolResults`, `archivedToolInputs`, `schemaTruncated`, and `guidanceDiagnostics` (warning when `AGENTS.md` exceeds its 32 KiB recommended budget). Before a first measurement exists, it queries `window.api.sessions.diagnostics` to summarize turn and checkpoint counts. Provider wire framing, hidden reasoning state, and provider-side capacity remain outside this approximate projection.

### Single-Source `ThemeState`

[`AppearancePreferences`](../../src/main/desktop/appearance-preferences.ts) owns `<userData>/preferences.json` via `JsonDocument<ThemePreferences>`, keeps Electron's `nativeTheme.themeSource` synchronized, resolves one complete `ThemeState` (`appearance`, `activeThemePreset`, `shikiThemes`, and stored preferences), supplies `getWindowBackgroundColor()` for initial window creation, and broadcasts `Appearance_ThemeChanged` to every live window on mutations or OS theme updates.

In the renderer, [`AppearanceProvider`](../../src/renderer/components/appearance-provider.tsx) subscribes to `window.api.appearance.onThemeChange` before `getThemeState()` resolves and guards bootstrap and mutation commits with a monotonic `revision` ref so stale responses can never overwrite a newer push event. Theme attributes (`data-appearance`, `data-theme-preset`, `.dark`, `colorScheme`) apply in `useLayoutEffect` before paint (see [Styling](../styling.md)).

## Follow-Ups, Steering, and Diagnostics

### Pending Follow-Up Queue

Pending follow-ups belong to the desktop session and are persisted in SQLite's `session_follow_ups` table ([`src/main/ai/session/follow-ups.ts`](../../src/main/ai/session/follow-ups.ts), schemas in [`src/shared/ipc/schemas/follow-ups.ts`](../../src/shared/ipc/schemas/follow-ups.ts)):

- **Capacity and identity**: Up to `FOLLOW_UP_LIMIT = 10` plain-text items per conversation, each at most `FOLLOW_UP_TEXT_LIMIT = 65,536` UTF-16 code units. Each item's turn request ID is deterministically `follow-up:<item.id>`.
- **Transactional consistency**: `add` is idempotent across both queued items and already-recorded runs (`findRunByRequestId`) so retrying an unacknowledged add never duplicates a turn or clobbers a later edit. `swap` reorders adjacent items within a single transaction using transient position `0`. Because turn admission yields while preparing context and models, `consume` re-verifies the head item's ID and exact text (`checkHead`) inside the admission transaction before deleting the queue row and recording the user turn; a failed replay rolls back both, while a pre-admission error leaves the item queued.
- **Dispatch and renderer policy**: Pending items stay outside model history and execute with the session's current model, reasoning, and permission selections when dispatched. In [`FollowUpQueue`](../../src/renderer/hooks/chat/follow-up-queue.ts), only the live renderer session advances its queue after a successful turn; active editing holds dispatch; cancellation, failure, and reopening a saved conversation pause pending work until resumed; queue and stop controls remain separate from tool approvals.
- **Formal model**: [`FollowUpQueue.tla`](../../packages/coding-agent/models/FollowUpQueue.tla) verifies ordering, edit/remove/swap safety, idempotent add, and check-and-consume atomicity.

### Live Turn Steering

Steering delivers mid-turn plain-text corrections bound to the calling window, session, and active `requestId` ([`src/main/ai/session/journal/steering.ts`](../../src/main/ai/session/journal/steering.ts), contracts in [`packages/coding-agent/src/contracts/session.ts`](../../packages/coding-agent/src/contracts/session.ts)):

- **Bounds and idempotency**: Up to `MAX_STEERING_UPDATES = 32` corrections per attempt, each at most `MAX_STEERING_LENGTH = 8,192` UTF-16 code units after trimming. Client-generated IDs deduplicate retries idempotently and reject conflicting payloads under the same ID.
- **Journaled batch application**: The host journals receipt first (`steering_received` node + `turn_steering` row with canonical integrity digest and `status = 'pending'`). After the in-flight tool batch settles (or when a correction arrives at a text-only finish, triggering another model step), the host prepares the next provider request with pending corrections in arrival order (`received_seq`), verifies the input budget, and atomically commits `steering_applied` for the batch before provider dispatch. Applying confirms inclusion in the prepared request (a provider may still fail or ignore the instruction). Unused corrections expire (`status = 'expired'`) when the attempt finishes or aborts and never enter provider history or follow-up queues.
- **Display markers and renderer reconciliation**: `TurnDisplayAssembler` inserts a `data-steering` marker at each applied correction so consecutive assistant replies stay visually distinct; interrupted attempts recover receipts from the journal without requiring a finalized assistant message. [`TurnSteering`](../../src/renderer/hooks/chat/turn-steering.ts) keeps receipt transitions monotonically terminal (`pending` -> `applied` | `expired`), queries `window.api.chat.listSteering` before retrying after a missed acknowledgement (clearing only the matching draft), and reconciles pending receipts after durable cancellation acknowledgement.
- **Formal model**: [`SteeringQueue.tla`](../../packages/coding-agent/models/SteeringQueue.tla) verifies arrival-order batching, duplicate idempotency, conflict rejection, and attempt-scoped expiry.

### Run History and Usage Diagnostics

Diagnostics provide a content-free, read-only operational view over the normalized SQLite session schema:

- **Per-session run diagnostics** ([`src/main/ai/session/diagnostics.ts`](../../src/main/ai/session/diagnostics.ts), [`src/shared/ipc/schemas/diagnostics.ts`](../../src/shared/ipc/schemas/diagnostics.ts)): Fetched on open or refresh via `window.api.sessions.diagnostics`. `getSessionDiagnostics` runs one normalized SQLite CTE query across `runs`, `turns`, `model_steps`, `tool_ledger`, `turn_steering`, `context_checkpoints`, and `compaction_notices` without scanning raw JSON event payloads or applying payload byte-truncation heuristics—every recent attempt reports `sampled: false`. Aggregate totals cover all recorded attempts; `recent` returns up to `RECENT_RUN_LIMIT = 10` attempts ordered by `turnOrdinal DESC, attempt DESC`. Missing durations (including interrupted runs) and unavailable token counters remain `null`. `permissionDenials` counts settled `tool_ledger` rows with `is_error = 1 AND is_permission_denied = 1`, and `repeatedFailures` computes `max(0, toolFailures - distinctFailedTools)`. Zero prompt text, tool arguments, or tool outputs cross the diagnostics channel.
- **Prompt-cache diagnostics**: `getSessionCacheDiagnostics` reuses the same normalized CTE query to compute exact `cachedInputTokens`, `cacheWriteTokens`, `inputTokens`, `outputTokens`, and step coverage (`tokenSteps`, `cachedSteps`, `cacheWriteSteps`) without widening the strict `SessionDiagnosticsSchema` IPC contract.
- **Workspace usage reports** ([`src/main/ai/session/usage.ts`](../../src/main/ai/session/usage.ts), served via [`SystemSettings`](../../src/main/ipc/system-settings.ts) `usage` and `export-usage` actions): `readUsage(database, period)` aggregates exact per-(model, workspace) run, failure, tool-call, checkpoint, step, and token/cache totals over a `UsagePeriod` using a materialized `scoped_runs` CTE over the same normalized tables.
