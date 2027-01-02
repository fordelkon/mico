# Desktop Host

[简体中文](desktop-host.zh-CN.md) · [Architecture hub](README.md) · [Process and import rules](../design.md) · [ADR-001](../adr/001-typed-ipc-boundary.md)

To trace a chat request, start at the [renderer transport](../../src/renderer/services/ai-transport/electron-chat-transport.ts). To change a native operation, start at the [IPC manifest](../../src/shared/IpcChannel.ts). To change what a turn does after admission, see [Session Runtime](session-runtime.md).

**Who owns a request?** The [chat handler](../../src/main/ipc/handlers/chat.ts) binds the request to the sending window. The [turn registry](../../packages/coding-agent/src/runtime/turn/registry.ts) looks up active work by owner and request ID. When a stop appears ineffective, check those two identifiers before inspecting [turn settlement](session-runtime.md). Closing a stream in the renderer can precede cancellation in the host.

## Process Lifecycle and IPC

[![Which window can start or stop a reply?](../diagrams/mico-architecture.svg)](../diagrams/mico-architecture.html)

### Ordered Startup

[Main](../../src/main/main.ts) applies `MICO_USER_DATA_DIR` before acquiring the single-instance lock. A second instance asks the owner to show its window. After Electron is ready, `createMainServices` builds an immutable [path registry](../../src/main/desktop/paths.ts) rooted at `userData`, injects storage paths and registers the [provider draft acknowledgement](../../src/main/desktop/window/closing.ts) before a window can request a save.

[`runStartupPhases`](../../src/main/desktop/lifecycle.ts) waits for each phase before entering the next. Tasks within a phase run concurrently.

1. Initialize the secret vault, preferences, system settings, appearance, session database and catalog database.
2. Initialize [Models](../../src/main/ai/models/models.ts) and its provider database after the vault is available.
3. Initialize workspaces, MCP servers and memories. The workspace and MCP domains share a catalog index.

[SessionHost](../../src/main/ai/session/host/session-host.ts) supplies a SQLite store, approvals, telemetry and [turn policy](../../src/main/ai/session/host/agent-policy.ts) to [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts). Startup recovers interrupted runs and active goals and expires stale approvals before scheduling tasks. Main then initializes the window, tray and terminal manager and [registers IPC](../../src/main/ipc/register.ts). A startup failure shows a native error and exits. For an unknown migration, back up the data and use a compatible build. Developers can point `MICO_USER_DATA_DIR` at an empty folder.

[MainWindow](../../src/main/desktop/window/main-window.ts) uses the display nearest the pointer, falling back to the primary display. The restored window is centered and capped at 1,000 × 800 within that work area. If display information is unavailable it starts with those dimensions. At `ready-to-show`, main maximizes the window before showing it.

### Ordered Shutdown and Window Closing

[Window close](../../src/main/desktop/window/closing.ts) hides the window when the tray can keep it open and `closeToTray` is enabled. Otherwise the close path checks confirmation and flushes provider drafts. A running reply or summary requires confirmation even if `confirmQuit` is off.

On quit, main waits for startup, stops scheduled tasks and terminals, tells the tray to quit and calls `agent.beginShutdown()` to stop admission and summaries. MCP starts closing while the window flushes drafts. Main drains the agent and awaits MCP close before running the registered disposers.

- Concurrent close and quit requests share one flush per sender. `Providers_DraftFlushed` means the attempt settled, including a failed save. Destruction or a one-second timeout also releases the wait.
- `LifoDisposer` runs tasks → terminal → session host → models → memories → catalog DB → session DB → tray. The first two may already be stopped. The session host detaches subagent events and disposes classifiers and the agent. Each disposer gets a separate two-second timeout by default. A timeout permits the next disposer to run and does not cancel the previous promise. Main logs failures and resumes quit.
- Forced termination can bypass the drain. See [recovery](storage-and-durability.md) for the durable boundary.

### Typed IPC Boundary and Sender Teardown

1. [`ipcManifest`](../../src/shared/IpcChannel.ts) names invoke, push and acknowledgement methods. [Desktop contracts](../../src/shared/ipc/contracts.ts) bind channels to schemas and derive `DesktopApi`. Use [`@mico/protocol`](../../packages/protocol/README.md) for reusable wire types.
2. [MainWindow](../../src/main/desktop/window/main-window.ts) enables the sandbox, blocks untrusted navigation and denies new windows. It may forward HTTP, HTTPS or mail links to the OS. [Registration](../../src/main/ipc/register.ts) accepts only the sender's main frame with a trusted URL and an owning window. Development uses the configured renderer origin when present. Packaged builds require the exact renderer file URL.
3. [`registerInvokeChannels`](../../src/main/ipc/transport/define-channel.ts) checks the sender before parsing input, invokes a [domain handler](../../src/main/ipc/handlers/) and validates output. The wire result is `IpcResult<T>`. Failures include `UNTRUSTED_SENDER`, `INVALID_INPUT`, `INVALID_OUTPUT`, a handler's structured error or the `INTERNAL` fallback.
4. [Preload](../../src/preload/desktop-api.ts) unwraps the envelope into a value or throws `IpcError`. [`@renderer/api`](../../src/renderer/api/index.ts) reads the live bridge. Use `desktopApi` for desktop operations, `getDesktopApi()` for optional access and `useIpcEvent` for component subscriptions. Preload shares one Electron listener per ordinary push channel until the last unsubscribe. Draft acknowledgements use a separate request/ack pair.

[Chat handlers](../../src/main/ipc/handlers/chat.ts) request a subagent subscription before starting a turn for the calling sender. A successful invoke only acknowledges the start call. Watch `Chat_TurnEvent` for admission failure, progress and settlement. The [stream coalescer](../../src/main/ipc/transport/stream-coalescer.ts) flushes buffered deltas after 16 ms, at 2,048 characters or before a different event. [`sendIpcEvent`](../../src/main/ipc/transport/event-emitter.ts) skips destroyed senders and drops payloads that fail the event schema.

| Push path | What can be combined |
| --- | --- |
| `chat.onTurnEvent` | Per-stream buckets for consecutive text or reasoning deltas without provider metadata (matching session, request, chunk type and ID), live tool output deltas (matching tool call and stream), and Code Mode console chunks (matching tool call, epoch and output stream). Duplicate subagent frames are omitted when `agents.onEvent` is attached. |
| [`agents.onEvent`](../../src/main/ipc/handlers/agents.ts) | Per-stream buckets for consecutive subagent deltas matching session, run, worker, stream, step and tool call, with secret redaction applied on flush. Run updates and timeline events flush buffered output only for that run. |
| [`approvals.onGrantsChanged`](../../src/main/ipc/handlers/approvals.ts) | Individual grant change notifications. Query the grant list for the current records. |

[RendererSenderGate](../../src/main/ipc/transport/renderer-sender-gate.ts) watches crashes, cross-document main-frame navigation and destruction. Teardown aborts the sender's turns, runs keyed cleanups for stream buffers and terminal subscriptions, and cancels its manual compactions. [ToolApprovals](../../src/main/ai/session/governance/approvals.ts) rejects responses from another owner. See [ApprovalSenderLifecycle](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla) for the modeled cases.

## Models and Provider Library

### ProviderDatabase and Main-Process Resolution

[ProviderDatabase](../../src/main/data/providers/database.ts) uses the common SQLite engine and [ordered migrations](../../src/main/data/providers/migrations.ts). It seeds Ollama and a singleton selection row. [Library queries](../../src/main/ai/models/provider-library.ts) use prepared SQL and transactions for replacement and discovery. Removing an entry clears dangling selections. Discovery keeps manual models and initially disables new entries. [Row conversion](../../src/main/ai/models/provider-library-codec.ts) handles configuration, capabilities and pricing.

- [Models](../../src/main/ai/models/models.ts) requires both model and provider to be enabled. Only an unbound session uses the global choice. Background models resolve separately. A retry must match the original entry, provider, model ID and configuration digest. The digest omits the API key and masks recognized credential headers. The [adapter cache](../../src/main/ai/models/provider-cache.ts) keys on the full resolved configuration, so credential changes create a fresh adapter.
- [SecretVault](../../src/main/security/secret-vault.ts) implements the Electron-free [secret contracts](../../src/main/security/contracts.ts) over injected Electron `safeStorage` callbacks for named secrets in `secrets.json` and provides a codec for inline provider API keys. Vault management returns metadata and hints. Main resolves named keys and headers when building a connection. Missing references block use. [Secret changes](../../src/main/ipc/handlers/desktop.ts) invalidate provider and affected MCP caches.
- Model tests and discovery use resolved connections. See [Provider Protocols](provider-protocols.md) for stream handling.

### Provider Drafts and Reconciliation

[ProviderLibraryProvider](../../src/renderer/components/providers/provider-library.tsx) separates state from actions. Incomplete text stays in form state. Valid edits update a ref synchronously and enter a serialized [autosave queue](../../src/renderer/components/providers/use-autosave-queue.ts) with a 150 ms debounce. Only a current revision adopts main's sanitized selection. A failed save keeps edits available for retry.

Structural actions reserve their place before awaiting draft commits. Adding or syncing models re-reads the authoritative catalog while retaining newer local connection edits. A failed read blocks whole-library saves until reconciliation succeeds. Selecting or editing a model flushes immediately so the next send sees the saved choice.

## Workspaces and Project Catalog

[Workspaces](../../src/main/ai/workspace/workspaces.ts) resolves project IDs to roots from `workspace-projects.json`. Initially the default is `<userData>/workspaces/default`. Adding a directory canonicalizes it and reactivates a matching archived entry. Choose a different default before archiving the current one. [JsonDocument](../../src/main/data/atomic-json.ts) serializes updates and replaces a file from a sibling temporary file. A failed write keeps the previous committed snapshot.

### Editing Skills and Browsing Files

- [WorkspaceSkillManager](../../src/main/ai/workspace/skills/manager.ts) takes lazy snapshots and mirrors metadata to the catalog. The composer applies skill preferences. [Settings](../../src/renderer/components/settings/skills/use-skills-catalog.ts) lists effective skills without that filter and falls back to the default or first project. Reading a skill by ID grants no invocation rights.
- Edits target project or user `.agents/skills`. Copy other sources before editing. Renaming moves resources with the folder. Deletion removes `SKILL.md` and an empty parent. [Import](../../src/main/ai/workspace/skills/importer.ts) binds a preview token to the project. A new preview replaces the prior snapshot. A Markdown import includes just the document. Folder imports reject links and special files and bound supporting resources to 16 MiB and 512 entries.
- [Files](../../src/main/ai/workspace/inspector/file-tree.ts) lists up to 600 entries through depth 6, skipping ignored names and symlinks. Searches and **Touched** filters can go deeper, counting only matches. File previews enforce containment, check for binary content and redact detected secrets. [Changes](../../src/renderer/components/chat/workspace-dock/changes-tab.tsx) presents workspace changes separately from the transcript.
- [Terminal processes](../../src/main/desktop/terminal/pty-session.ts) use PowerShell and ConPTY via `node-pty` on Windows by default. POSIX uses a `python3` PTY bridge. Main selects the registered working directory when [creating a terminal](../../src/main/ipc/handlers/terminal.ts).

### Session Controls

[Session controls](../../src/renderer/components/chat/conversation/session-controls.tsx) send [actions](../../src/main/ai/session/host/session-actions.ts) against the active branch. Mutations other than stopping a goal require an idle session.

- **Branches** requires an empty follow-up queue and reconciled tool outcomes. Forks also require the current head and no pending recovery. Switching clears cached runtime state. Branches share workspace files.
- **Plan** adds, replaces or revokes constraints and can undo recorded folds.
- **Goals** offers **Run once** for a single read-only report and **Auto run** for bounded retries when the final report lacks the required text. Each model call can incur charges. A receipt confirms the presence of that text only. Auto run stops on cancellation, an execution error, an unknown tool outcome or a budget limit. A verifier exception retries the same check up to twice before pausing. Restart never initiates a new turn. Restart failed or interrupted research from Goals after resolving unknown tool outcomes.
- **Permissions** shows up to 100 recent decisions with redacted reasons. Dismissing an interrupted review cancels the pending approval. A retry requires fresh authorization.

### Containment and Approval

The [composer](../../src/renderer/components/chat/composer/composer-permission-selector.tsx) separates access (Workspace, Read-only, Full) and approval (Request, Auto, Turbo, Plan) for the current chat. [Chat and Permissions](../../src/renderer/components/settings/new-chat-access.tsx) share new-chat defaults, initially **Workspace · Request**. New sessions capture both choices. Existing sessions use [`sessions.setExecutionModes`](../../src/main/ipc/handlers/sessions.ts) for changes. [SessionHost](../../src/main/ai/session/host/session-host.ts) prefers explicit turn settings over saved modes. [Desktop policy](../../src/main/ai/session/host/agent-policy.ts) supplies missing defaults and enforces read-only restrictions for unattended work. Chat → Tools limits tool availability on the next turn in every chat.

- **Model review** configures guidance, fast and approval models, timeouts and denial limits for Auto and Turbo. Reviews may cost money and share user instructions, recent decisions and operation context with the model. Use **Permissions by tool** or **Hooks** for mandatory prompts and blocks. Restoring permission defaults preserves saved grants and hooks.
- [OS command sandbox](../../src/renderer/components/settings/agents/permissions-sandbox-section.tsx) controls handling of unavailable isolation and network policy (Deny all, Allowlist only or Unrestricted). `approvals.getContainmentStatus` reports the effective backend and any degradation reason. The selected workspace mode alone does not prove kernel isolation.
- [Approval cards](../../src/renderer/components/chat/conversation/tools/tool-permission-card.tsx) offer a one-time decision and, when suggested, a scoped grant. [Approval grants](../../src/renderer/components/settings/agents/permissions-grants-section.tsx) lists saved permissions and supports individual or bulk revocation through the [grant store](../../src/renderer/stores/approval-grants-store.ts).
- Read-only research goals and [scheduled runs](../../src/main/desktop/tasks/scheduler.ts) pin `read-only` and `dont-ask`, disable Code Mode and skip model approval. Scheduled runs and Run once disable delegation. With default tool access and delegation enabled, Auto run can request up to two isolated foreground readers on the current model per attempt. The goal counts parent and worker steps together. Its limits cover turns, steps, active time and consecutive failures. The report driver does not supply cost data, so the generic USD cap cannot bound report spending. A task without a project uses the default workspace at execution time. A concurrent background run can cause a task to be skipped. The Scheduled tasks page subscribes to the running task ID. While it runs, manual read-only starts are disabled and reminders remain available.

## Renderer Chat and Composer

### Agents and Code Mode

With **Chat → Available tools** set to **Read-only** or **No tools**, **Agents** shows Code Mode as **Off** and marks enabled delegation as paused. Returning to **Default** restores saved preferences. The status bar counts queued workers separately from running workers. Select the queue to inspect the oldest waiting assignment. The inspector shows the worker's workspace, access and approval modes. For commands, check the approval card for the actual sandbox backend and network restrictions.

[Settings → Agents](../../src/renderer/components/settings/agents/agents-settings.tsx) groups delegation, roles, worker limits and code checks. [Desktop policy](../../src/main/ai/session/host/agent-policy.ts) requires default tool access for delegation and Code Mode. **Enable delegation** and **Allow shared context** control worker availability and whether a worker may inherit context. **Automatic delegation** defaults to on for new preferences. Previously saved choices still apply. It encourages the model to delegate independent work, which may use additional tokens. Turning it off asks the model to delegate only on explicit request. Use **Enable delegation** to control tool availability. Explorer, Planner, Verifier and Adversary have read-only profiles. Coder additionally requires a writable workspace and a [supported OS sandbox](../../packages/coding-agent/src/agents/isolation/worktree-pool/sandbox.ts). On Windows, [MXC](../../packages/coding-agent/src/tools/operations/sandbox/mxc.ts) must report native ProcessContainer and deny-path support. Without a writable worker, the parent can still make authorized edits while other roles investigate or review. Choosing Auto approval does not change containment or enable delegation.

[Opening or switching conversations](../../src/renderer/components/chat/chat-main.tsx) preloads saved child runs so header badges and the status bar can update before the tab opens. The [Agents tab](../../src/renderer/components/chat/workspace-dock/agents-tab.tsx) reads a [session-specific tree](../../src/renderer/stores/subagent-store.ts) with **All**, **Active** and **Needs attention** filters. [Chat](../../src/renderer/components/chat/workspace-dock/agents-inspector-pane.tsx) groups live output, approvals, timeline and report. Active runs offer **Steer**, **Force Wrap-Up** and **Cancel**. A stopped worker with saved history can receive a **Resume** request. [Changes](../../src/renderer/components/chat/workspace-dock/agents-worktree-diff.tsx) shows owned paths, file diffs and conflicts. Review before **Merge worktree** or confirming **Discard**.

Worker chat uses the main message list and composer surface. **Instruction** and **To parent** mark the two directions of the exchange. Each worker retains its own draft in memory. On desktop, select **Expand agent chat** to use the main area and **Restore side-by-side chat** to return to both panes. Use **Parent** to inspect the assigning worker or **Main chat** to return to the root conversation.

**Waiting for reply** identifies a worker that needs a decision. Select **Reply** on the assignment card or open the waiting worker from the status bar. The composer binds the answer to that question. If the parent already replied, a stale answer cannot start another assignment. This exchange does not grant tool approval.

The header prioritizes active panels and workers needing attention when space is tight. Delegation cards group counts by state and show each worker's current tool and active time when available. **Report** expands a Markdown summary in place. **Inspect** opens the worker's **Chat** with instructions, tool activity and replies. A live **Thinking** indicator carries no reasoning text. The transcript can show reasoning summaries after the provider finishes a block and private content is filtered out.

Workers use the desktop network retry settings for transient model errors before output begins. If the agent list fails to load, retry from the panel. **Resume** starts work in the background. After restarting the app, send a message in the main chat with delegation enabled to reconnect the coordinator before resuming a saved worker.

[Code checks → Code Mode](../../src/renderer/components/settings/agents/agents-harness-section.tsx) offers Off, Hybrid (default) and Code-only. With `RunCode` available, [Hybrid](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts) keeps ordinary tools visible. Code-only exposes `RunCode` plus available `ReadToolResult` and `FoldContext` tools. Nested calls still pass through policy. The [live store](../../src/renderer/stores/code-mode-store.ts) indexes console output and inner calls by tool call ID. [CodeModeTrace](../../src/renderer/components/chat/conversation/tools/code-mode-trace.tsx) combines those updates with saved results and shows paused approvals, replays, failures and return values.

When RunCode reuses an earlier result, its trace keeps the original execution time and any file changes. A denial or cancellation closes the pending step. A replayed failure remains visible as a failure.

### Renderer Stores and Appearance

[External stores](../../src/renderer/stores/index.ts) expose snapshots and subscriptions. [Preferences](../../src/renderer/stores/preferences-store.ts) queue patches per section and ignore stale reads after push updates. The [workspace catalog](../../src/renderer/stores/workspace-store.ts) shares in-flight loads. [Terminal state](../../src/renderer/stores/terminal-store.ts) separates project lists and session status from terminal output listeners.

[AppearancePreferences](../../src/main/desktop/settings/appearance.ts) persists `preferences.json`, synchronizes native appearance, chooses the window background and broadcasts a resolved `ThemeState`. Before React mounts, [bootstrap](../../src/renderer/main.tsx) calls [`preheatAppearance`](../../src/renderer/stores/appearance-store.ts). It applies the last local appearance or system fallback, subscribes before fetching and waits up to 1.5 seconds. Revisions prevent stale reads and saves from overriding later pushes. [AppearanceProvider](../../src/renderer/components/appearance-provider.tsx) connects mounted consumers to the store. See [Styling](../styling.md) for token ownership.

### Chat State Boundary and Transport

Use the [chat barrel](../../src/renderer/hooks/chat/index.ts) from product components.

| Concern | Owner |
| --- | --- |
| Conversation list, rename/delete, title updates and reply controls | [useChatWorkspaceState](../../src/renderer/hooks/chat/use-chat-workspace.ts) |
| Per-conversation SDK chat, approvals, queue, steering and recovery | [useChatSessions](../../src/renderer/hooks/chat/use-chat-sessions.ts) and [session factory](../../src/renderer/hooks/chat/chat-session-factory.ts) |
| Background replies and summaries across navigation | [useChatActivity](../../src/renderer/hooks/chat/use-chat-activity.ts) |
| Throttled message reads, restored document, skill, steering and tool parts, independent FIFO approval subscriptions | [Transcript hooks](../../src/renderer/hooks/chat/conversation-transcript.ts) |

[ElectronChatTransport](../../src/renderer/services/ai-transport/electron-chat-transport.ts) subscribes before sending, filters by request ID and batches consecutive text, reasoning and matching `tool-input-delta` chunks separately from main at 16 ms or 4,096 characters. It flushes before other chunks and terminal events. Local abort drops the pending batch, detaches listeners and requests cancellation in main. Sending and deletion wait for cancellation acknowledgement. A failed cancellation can be retried by request ID. Use **Retry stop** to request acknowledgement again. You can edit the draft while waiting, but cannot send it.

### Navigation and Composer Drafts

[useActiveSession](../../src/renderer/hooks/chat/use-active-session.ts) checks navigation revisions before applying a load or model capability response. First send captures the project and selections. If the user navigates away during creation, the accepted reply runs in the background. A missing explicitly selected project requires a new choice. The sidebar marks the target immediately. History loads independently of workspace availability checks, and sending stays blocked during the handoff.

In the workspace panel, arrow keys move focus across tabs. Enter or Space opens a panel. Browsing past Terminal does not start a shell. Files and Changes keep their filters when switching panels. In Settings, a search result reveals the matching controls. **Cancel discovery** stops an MCP discovery request and keeps the draft open.

[Drafts](../../src/renderer/components/chat/composer/draft/composer-drafts.ts) live in memory by conversation and branch. New chats share one draft across project selections. Acceptance clears only the captured draft. `admissionRejected` restores text, paste tokens and attachments, preserving later edits through **Switch drafts**. Failures after admission keep the recorded prompt.

The [editor](../../src/renderer/components/chat/composer/draft/composer-draft-editor.ts) tracks paste payloads alongside native undo and redo. Damaged or orphaned labels block sending. A single [token projection](../../src/renderer/components/chat/composer/draft/composer-draft-model.ts) resolves commands, skills and pastes.

### Display and Context Inspection

[TurnDisplayAssembler](../../packages/coding-agent/src/session/presentation/display.ts) preserves text, reasoning, tools and steering order in live and restored replies. The default assistant text limit is 262,144 characters. [Tool summaries](../../packages/coding-agent/src/session/presentation/tool-trace.ts) bound previews independently of provider replay. For uncertain tool outcomes, review the redacted call, verify the result separately and record evidence. Retry is a separate action.

[`/context`](../../src/renderer/components/chat/conversation/context-report.tsx) prefers the latest [live measurement](../../packages/protocol/src/context/measurement.ts). An idle saved chat without a live measurement requests `sessions.contextProjections` and uses the newest step when an estimate exists. The [breakdown](../../src/renderer/components/chat/conversation/context-report-breakdown.tsx) shows eight buckets when supplied, output reservation and free input space. Missing data may leave only model limits and history counts. The [inspector](../../src/renderer/components/chat/conversation/use-context-projections.ts) loads step detail on demand and resets its cache across sessions. Estimates exclude hidden provider state.

## Follow-Ups, Steering, and Diagnostics

### Pending Follow-Up Queue

[Follow-ups](../../src/main/ai/session/journal/follow-ups.ts) persist in `session_follow_ups` outside model history. [Limits](../../src/shared/ipc/schemas/follow-ups.ts) allow ten items of up to 65,536 UTF-16 code units each. The request ID `follow-up:<item.id>` deduplicates queued and recorded work. Admission rechecks the head ID and exact text in the transaction that consumes the row and records the turn. A rejected admission leaves the item queued.

[FollowUpQueue](../../src/renderer/hooks/chat/follow-up-queue.ts) uses current session selections at dispatch. Editing holds dispatch. Unsaved edits remain in memory across chat switches. **Save** persists the edit and **Cancel** drops it. Success permits the next item. Cancellation, failure and reopening a saved conversation pause the queue until resumed. See [FollowUpQueue.tla](../../packages/coding-agent/models/FollowUpQueue.tla).

### Live Turn Steering

[Steering](../../src/main/ai/session/journal/steering.ts) binds corrections to the owning sender, session and request. [Limits](../../packages/protocol/src/conversation/turn.ts) allow 32 corrections per attempt and 8,192 UTF-16 code units per trimmed correction. Reusing an ID with different text fails.

The journal records `pending` receipts. After outstanding tools settle, the next prepared request incorporates corrections in arrival order subject to the input budget. `applied` confirms inclusion before dispatch. The provider can still fail. Unused corrections expire with the attempt. [TurnSteering](../../src/renderer/hooks/chat/turn-steering.ts) reconciles a missing acknowledgement through `chat.listSteering` and keeps final receipt states stable. See [SteeringQueue.tla](../../packages/coding-agent/models/SteeringQueue.tla).

### Run History and Usage Diagnostics

[Diagnostics](../../src/main/ai/session/observability/diagnostics.ts) aggregate normalized rows without transferring prompt bodies, tool arguments or outputs. [The contract](../../src/shared/ipc/schemas/diagnostics.ts) covers totals and up to ten recent attempts. Missing durations and token counts stay nullable. Tool totals include settled calls and reconciled successes and failures. Repeated failures count errors beyond the first for each failed tool.

Cache diagnostics incorporate auxiliary model steps, including session-level usage without a run. [Usage reports](../../src/main/ai/session/observability/usage.ts) group ordinary and auxiliary usage by model and workspace for the selected period. [SystemSettings](../../src/main/desktop/settings/system-settings.ts) owns reporting and export.
