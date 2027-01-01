# E2E Testing Guide

[简体中文](README.zh-CN.md) · [Testing principles](../../docs/testing.md) · [CI and releases](../../docs/ci.md)

## Run

For local regression without paid requests, select **`electron`** explicitly. Run from the repository root after `pnpm install`.

```sh
pnpm build
pnpm test:e2e --project=electron
pnpm test:e2e --project=electron tests/e2e/specs/tools.spec.ts
pnpm test:e2e --project=electron --debug
pnpm exec playwright show-report
```

Rebuild after source changes. [Global setup](global-setup.ts) requires `out/main/index.js` even for packaged tests. It loads the root `.env` with process variables taking precedence. **An unfiltered `pnpm test:e2e` includes all registered projects, including paid checks if enabled.**

[Playwright](../../playwright.config.ts) uses one worker because Electron tests share foreground focus. Defaults include a 60-second test timeout, zero retries locally and two retries in CI. [The Electron fixture](fixtures/electron.fixture.ts) creates a temporary workspace, home (`USERPROFILE` on Windows or `HOME` elsewhere) and `MICO_USER_DATA_DIR` for each test. Relaunch preserves the same storage. Read `app.window` and `app.electronApp` again after `app.relaunch()`. The initial fixture aliases still point to the old instance. Cleanup closes Electron and removes the temporary tree even on failure.

## Packaged application smoke

[Release](../../.github/workflows/release.yml) tests unpacked applications before publication. [Packaged smoke](specs/packaged-smoke.spec.ts) checks `app.isPackaged`, the ASAR URL, provider setup through Settings, bundled Grep and SQLite persistence across restart. Windows also opens and closes a ConPTY terminal. On a host with native MXC and deny-path support, a separate smoke test verifies that the packaged application detects MXC and a command cannot read the protected fixture. The macOS fixture uses a mock keychain for the ad hoc signed build. These checks leave installer execution and OS download acceptance untested.

Set `MICO_E2E_EXECUTABLE_PATH` in the launching environment **before** Playwright reads its configuration. Only then is `packaged-smoke` registered. A missing binary fails launch. Run `pnpm build` first, then pick one platform.

**Windows x64, PowerShell**

```powershell
pnpm exec electron-builder --win --x64 --dir --publish never
$previousPath = $env:MICO_E2E_EXECUTABLE_PATH
try {
  $env:MICO_E2E_EXECUTABLE_PATH = (Resolve-Path 'dist/win-unpacked/Mico.exe').Path
  pnpm test:e2e --project=packaged-smoke
} finally {
  $env:MICO_E2E_EXECUTABLE_PATH = $previousPath
}
```

**macOS arm64**

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --mac --arm64 --dir --publish never -c.mac.identity=- -c.mac.hardenedRuntime=false
MICO_E2E_EXECUTABLE_PATH="$PWD/dist/mac-arm64/Mico.app/Contents/MacOS/Mico" pnpm test:e2e --project=packaged-smoke
```

## Coverage and ownership

The [source specs](specs/) exercise real adapters, IPC, tools, files and SQLite against loopback services.

| Spec files | Scenarios |
| --- | --- |
| [app-launch](specs/app-launch.spec.ts), [architecture-owners](specs/architecture-owners.spec.ts) | Maximized startup, platform, absence of a generic Electron bridge, composer readiness and draft flush on native quit |
| [model-settings](specs/model-settings.spec.ts), [conversation-navigation](specs/conversation-navigation.spec.ts) | Model limits, thinking depth, dark theme, settings search, shortcuts, project selection and draft isolation |
| [chat](specs/chat.spec.ts), [markdown](specs/markdown.spec.ts) | Context report, scrolling, fenced code, stop, retry, restart, footnotes and wrapped lists |
| [composer-editing](specs/composer-editing.spec.ts), [composer-paste](specs/composer-paste.spec.ts) | Skill completion, IME, native undo, paste labels, mirror alignment after restoring and resizing the window, expanded copy and send |
| [follow-ups](specs/follow-ups.spec.ts), [steering](specs/steering.spec.ts) | Ordering, navigation, stop, resume, correction receipts and pending approvals |
| [mcp](specs/mcp.spec.ts), [permissions](specs/permissions.spec.ts) | Discovery, selective enablement, argument checks, deny, stop, session rules, command edits and model approval |
| [tools](specs/tools.spec.ts) | Reviewed skill extraction, discovery warnings, edits, command output and scrolling |
| [sessions](specs/sessions.spec.ts), [persistence](specs/persistence.spec.ts) | Research goals, branch isolation, rename, deletion, completed replies and unexpected stream termination |
| [compaction](specs/compaction.spec.ts), [memory](specs/memory.spec.ts) | Summary cancellation, fallback, post-restart checkpoints and original message access for approved memory |

### Agent coverage limits

[Agent activity](specs/agent-activity.spec.ts) drives two `SpawnAgent` workers through a local provider. It checks simultaneous running and failed states, keyboard report expansion and inspection, and restored findings and handoff in a narrower dark window after relaunch. A two-read `RunCode` chain must restore only the selected output in the log. These checks exercise the conversation view. The [Agents tab](../../src/renderer/components/chat/workspace-dock/agents-tab.test.tsx), [permission selector](../../src/renderer/components/chat/composer/composer-permission-selector.test.tsx) and [Code Mode trace](../../src/renderer/components/chat/conversation/tools/code-mode-trace.test.tsx) own their local interactions. [IPC tests](../../src/main/ipc/register.test.ts) cover subscription handling separately.

## Writing scenarios

- Use the [local provider fixture](fixtures/local-provider.fixture.ts). By default [`seedLocalProvider`](utils/provider.ts) configures the app through its public preload API and reloads. Set `test.use({ providerSetup: 'ui' })` to test Settings itself. Never inject answers or tool results through IPC.
- [Queue responses](utils/local-provider.ts) before sending. Release held streams explicitly. `close()` ends the connection without a terminal marker and `finish()` sends one. Wait for HTTP close on stop and observe past the Retry-After deadline when testing cancellation.
- [Chat helpers](utils/chat.ts) wait for final answer content, the copy action, a hidden Stop button and an editable composer. Locate accessible controls and named regions. Separate message content from reasoning and tools using slots and test IDs.
- Check workspace bytes alongside visible results. Stub the [folder chooser](utils/workspace.ts) at the OS boundary. Use synthetic clipboard events to preserve the user's clipboard. Attach evidence to the report.
- For skill discovery and containment start with [snapshot tests](../../packages/coding-agent/src/knowledge/skills/snapshot.test.ts). For the settings view use [settings tests](../../src/renderer/components/settings/skills/skills-settings.test.tsx). The Electron scenarios own cross-process invocation.

## Failure evidence

The fixture records context traces per launch outside the real-provider project. Passing traces are deleted. Failures can attach traces, masked screenshots, renderer errors and child stderr. There is no video or full assertion history. The local provider fixture attaches `local-provider-errors.txt` when it recorded invalid or unexpected requests.

Never trace paid checks. Use the [provider helper](utils/provider.ts) for native API key entry, mask password fields and redact credentials in diagnostics. Keep secrets out of logs, assertions and titles.

## Real provider checks

**These requests spend provider credits.** Keep opt-in flags scoped to the command. Set `MICO_E2E_API_KEY` in the environment or a gitignored `.env` using [the example](../../.env.example). One key is shared across protocols. Configure only intended endpoints. [Unconfigured protocols](utils/real-provider.ts) skip.

| Protocol | Base URL | Model |
| --- | --- | --- |
| OpenAI-compatible | `MICO_E2E_OPENAI_BASE_URL` | `MICO_E2E_OPENAI_MODEL` |
| Anthropic-compatible | `MICO_E2E_ANTHROPIC_BASE_URL` | `MICO_E2E_ANTHROPIC_MODEL` |

The [chat smoke](specs/real-provider.spec.ts) checks for a completed nonempty reply. The following examples select only the OpenAI-compatible chat case. Replace `openai` with `anthropic` for the other endpoint.

```sh
MICO_E2E_REAL_PROVIDER=1 pnpm test:e2e --project=real-provider --grep "through the openai endpoint" --retries=0
```

```powershell
$previousOptIn = $env:MICO_E2E_REAL_PROVIDER
try {
  $env:MICO_E2E_REAL_PROVIDER = '1'
  pnpm test:e2e --project=real-provider --grep "through the openai endpoint" --retries=0
} finally {
  $env:MICO_E2E_REAL_PROVIDER = $previousOptIn
}
```

The online memory lifecycle requires **both** flags. Limit the invocation to one protocol and disable retries.

```sh
MICO_E2E_REAL_PROVIDER=1 MICO_E2E_REAL_MEMORY=1 pnpm test:e2e --project=real-provider --grep "online memory via openai" --timeout=240000 --retries=0 --output=test-results/memory-live-openai
```

The test checks scope, key and quote before approving a synthetic project preference. It restarts, verifies recall, checks the original message, edits the record, switches projects and verifies forgetting. Read turns disable tools. Exact answer matching measures directed writes and automatic recall. It cannot establish spontaneous learning. `online-memory-results.json` includes protocol, model, timings and aggregate usage without prompts, answers or credentials.

The manual [Provider checks workflow](../../.github/workflows/provider-checks.yml) can exercise every configured endpoint. Its protocol selector applies only to optional live context evaluations.
