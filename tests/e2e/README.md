# E2E Testing Guide

Playwright launches built Electron with a fresh `userData` dir and temp
workspace per test. Relaunch tests reuse storage; fixtures close Electron and
clean temp dirs even on failure.

## Run

Run `pnpm install` then `pnpm build`; rebuild after source changes (Electron
loads `out/`, not the dev server).

```sh
pnpm test:e2e --project=electron # Local regression (no API key)
pnpm test:e2e # Source projects (real-provider skips)
pnpm test:e2e --project=electron tests/e2e/specs/tools.spec.ts # Single spec
pnpm test:e2e --project=electron --debug # Debug; report: pnpm playwright show-report
```

Config: [playwright.config.ts](../../playwright.config.ts) (sequential per
platform). [e2e.yml](../../.github/workflows/e2e.yml) runs source regression on
Windows/macOS. The release workflow runs packaged smoke, and local packaged
verification remains available through the command below. Paid checks run via
manual [provider-checks.yml](../../.github/workflows/provider-checks.yml). See
[CI procedures](../../docs/ci.md) for lint, typecheck, coverage, scope
selection, packaging, and ad hoc signing.

## Packaged application smoke

[e2e.yml](../../.github/workflows/e2e.yml) builds Win x64 (`windows-2022`) and
macOS arm64 (`macos-15`) (`--publish never`), runs bundled Grep in a real
workspace, and restarts to verify SQLite persistence via loopback fixtures. See
[CI procedures](../../docs/ci.md) for signing, notarization, Gatekeeper/SmartScreen,
and release policy.

```sh
# macOS arm64 (Win x64: --win --x64 --dir --publish never, exe dist/win-unpacked/Mico.exe)
pnpm build
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --mac --arm64 --dir --publish never -c.mac.identity=- -c.mac.hardenedRuntime=false
MICO_E2E_EXECUTABLE_PATH="$PWD/dist/mac-arm64/Mico.app/Contents/MacOS/Mico" pnpm test:e2e --project=packaged-smoke
```

`packaged-smoke` registers only when `MICO_E2E_EXECUTABLE_PATH` is set; missing
binaries fail launch, and the spec asserts `app.isPackaged`.

## Coverage and ownership

| Spec | Scenarios |
| --- | --- |
| `app-launch` | Window opens, editable composer, Shift+Enter multiline draft |
| `appearance` | Dark theme persists across restart |
| `model-settings` | Window presets and output reservation, skill suggestions in dark mode, persisted model limits, thinking depth and zero temperature |
| `chat` | Inline `/context` report (stream/nav/dark), multi-turn, auto-follow, modified Enter ignored, partial vs complete, fenced-code geometry/scroll, stop/send, 401 retry across restart, Retry-After stop |
| `composer-editing` | `$` skill completion, mirror, native undo/redo, atomic word delete, IME handoff |
| `composer-paste` | Long paste collapse, undo/redo, expanded copy/send, mirror (theme/resize), label guard/restore |
| `markdown` | Repeated footnotes/backrefs (light/dark, no external launch), streaming vs complete fences, list/task alignment |
| `follow-ups` | Queue while streaming, pause/edit, nav dispatch, reorder & resume after restart |
| `mcp` | Loopback discovery, selective enable, approval, approved args at boundary |
| `steering` | In-place correction across restart, pending-approval steering, stopped correction dropped |
| `agent-activity` | Parallel research partial failure & handoff after restart, dependent read chain |
| `permissions` | Deny then keyboard-approve write (light/dark), background indicator & stop |
| `persistence` | Completed transcript, partial reply, clean-EOF failure survive restart |
| `sessions` | Sidebar rename and delete survive restart |
| `architecture-owners` | Pending provider URL edit survives Native Quit before debounce |
| `workspaces` | Add real temp folder via settings |
| `conversation-navigation` | Shortcut chat switch/drafts, settings search after rename, project draft/history sync |
| `tools` | Diffs/command output, dark min-size, edit kept on transient error, file/transcript restart, failed read, `$` skill warnings, resource read and reviewed extraction |
| `compaction` | Pending/cancel, empty-summary keeps history, confirmation across theme switch |
| `packaged-smoke` | Bundled Grep and SQLite persistence in packaged binary |
| `real-provider` | Opt-in OpenAI-compatible and Anthropic-compatible replies |

Local regression stubs only the model over loopback HTTP (SSE, held streams,
tool calls, errors); provider adapter, IPC, tools, filesystem, and SQLite stay
real. Validates app behavior, not deployed endpoints.

- `fixtures/electron.fixture.ts`, `fixtures/local-provider.fixture.ts`: isolated lifecycle, error checks, evidence, loopback endpoint, UI setup.
- `utils/local-provider.ts`: queued foreground responses (unexpected/malformed fail); deterministic titles.
- `utils/provider.ts`, `utils/real-provider.ts`: settings UI setup and real-endpoint config.
- `utils/chat.ts`: waits for reply, completed action, stop, editability (first text/tool status ≠ completion).
- `utils/appearance.ts`, `utils/edit-keys.ts`, `utils/wait-helpers.ts`, `utils/workspace.ts`: theme, edit keys, readiness, folder-chooser stub.
- `specs/`: user scenarios; helpers never register tests.

## Writing scenarios

Follow [docs/testing.md](../../docs/testing.md). Assert user outcomes with real
internals; never inject replies/tool results via IPC. Verify workspace bytes
alongside UI; stub the folder chooser only at its OS boundary.

Queue responses before sending. Release held streams via explicit action, never
sleep. On stop, wait for HTTP close; during Retry-After, observe past the
deadline. `close()` ends HTTP without a terminal marker; `finish()` sends it.
Protocol tests may assert tool results reach the provider.

Use `app.window` after `app.relaunch()` (`mainWindow`/`electronApp` stay on the
prior instance). Scope locators to named regions, accessible controls, and
`data-slot`/test-id boundaries separating body content from reasoning/tools.

## Failure evidence

Electron runs outside Playwright's default fixture, so the fixture records
[context traces](https://playwright.dev/docs/api/class-tracing) (per restart;
passing traces deleted; no full assertion history/video) and attaches
[screenshots](https://playwright.dev/docs/api/class-testinfo#test-info-attach)
and child stderr on failure.

Real-provider runs never trace. Enter secrets via native input evaluation (not
`fill(secret)`), mask password inputs in screenshots, redact the API key in
errors, and keep credentials out of titles, assertions, and logs.

## Real provider checks

Copy `.env.example` to `.env` (loaded at setup; env vars win; never commit) and
set `MICO_E2E_API_KEY` plus `MICO_E2E_OPENAI_BASE_URL`/`MODEL` or
`MICO_E2E_ANTHROPIC_BASE_URL`/`MODEL`. Opt in (spends credits):

```sh
MICO_E2E_REAL_PROVIDER=1 pnpm test:e2e --project=real-provider
# PowerShell: $env:MICO_E2E_REAL_PROVIDER='1'; pnpm test:e2e --project=real-provider; Remove-Item Env:MICO_E2E_REAL_PROVIDER
```

Unconfigured protocols skip; configured runs assert a nonempty completed reply.
CI reads `MICO_E2E_API_KEY` from the `e2e` secret and workflow vars.

## Remaining coverage

Not yet covered: release-installer validation, real native dialogs, attachments,
provider discovery, broader theme/scrolling regressions. Local runs do not
replace real-provider checks.

Skill catalog tests follow [docs/testing.md](../../docs/testing.md) owners:
`packages/coding-agent/src/skills/snapshot.test.ts` (discovery/containment),
`src/renderer/components/settings/skills/skills-settings.test.tsx` (settings),
and `tools.spec.ts` / `composer-editing.spec.ts` (`$` invocation).
