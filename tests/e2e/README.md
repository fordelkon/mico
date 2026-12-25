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

Config: [playwright.config.ts](../../playwright.config.ts) (sequential because
tests share foreground window focus). Composer copy and paste use synthetic
clipboard events with isolated data to preserve the user's OS clipboard.
The `E2E / <os>` matrix in [ci.yml](../../.github/workflows/ci.yml) runs source
regression on Windows/macOS. [release.yml](../../.github/workflows/release.yml)
runs packaged smoke, and local packaged verification remains available through
the command below. Paid checks run via manual
[provider-checks.yml](../../.github/workflows/provider-checks.yml). See
[CI procedures](../../docs/ci.md) for lint, typecheck, coverage, scope
selection, packaging, and ad hoc signing.

## Packaged application smoke

[release.yml](../../.github/workflows/release.yml) builds the release binary,
runs `packaged-smoke` (bundled Grep in a real workspace plus restart to verify
SQLite persistence via loopback fixtures), and archives the smoke log. See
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
| `app-launch` | Window opens, preload security boundary, editable composer, attached launch screenshot |
| `model-settings` | Full Settings UI provider setup, title/tool/compaction settings, model limits, thinking depth, zero temperature, and dark theme across restart |
| `chat` | Inline `/context` report (stream/nav/restart), auto-follow (Enter and button), fenced-code geometry/scroll, stop/unfinished controls, 401 retry across restart, Retry-After stop |
| `composer-editing` | `$` skill completion, mirror, native undo/redo, atomic word delete, IME handoff |
| `composer-paste` | Long paste collapse, undo/redo, expanded copy, mirror (theme/resize), label guard/repair, and expanded send |
| `markdown` | Repeated footnotes/backrefs (no external launch), wrapped list and task-item alignment |
| `follow-ups` | Queue while streaming and nav dispatch, stop/reorder/restart/resume |
| `mcp` | Loopback discovery, selective enable, approval, approved args at boundary, restart persistence |
| `steering` | Applied and stopped corrections across restart, pending-approval steering |
| `agent-activity` | Parallel research partial failure, handoff, and `RunToolProgram` read chain across restart |
| `permissions` | Deny then keyboard-approve write, background indicator & stop |
| `persistence` | Completed transcript and clean-EOF partial failure survive restart |
| `sessions` | Sidebar rename and delete survive restart |
| `architecture-owners` | Pending provider URL edit survives Native Quit before debounce |
| `conversation-navigation` | Shortcut chat switch/drafts, settings search after rename, workspace add and project draft/history sync |
| `tools` | Reviewed `SaveSkill` extraction, diffs/command output/viewport fit/collapse, edit kept on transient error, file/transcript restart, `$` discovery warnings/retry and skill resource read across restart |
| `compaction` | Pending/cancel across nav, empty-summary fallback, accepted `/compact` preserving drafts and shaping post-restart requests |
| `packaged-smoke` | Full Settings UI setup, bundled Grep, and SQLite persistence in packaged binary |
| `real-provider` | Opt-in OpenAI-compatible and Anthropic-compatible replies via Settings UI setup |

Local regression stubs only the model over loopback HTTP (SSE, held streams,
tool calls, errors); provider adapter, IPC, tools, filesystem, and SQLite stay
real. Validates app behavior, not deployed endpoints.

- `fixtures/electron.fixture.ts`, `fixtures/local-provider.fixture.ts`: isolated lifecycle, error checks (`local-provider-errors.txt` always attached on failure and asserted empty on pass), evidence, loopback endpoint, and `seedLocalProvider` default setup (`test.use({ providerSetup: 'ui' })` for full Settings UI setup).
- `utils/local-provider.ts`: queued foreground responses (unexpected/malformed fail); deterministic titles.
- `utils/provider.ts`, `utils/real-provider.ts`: `seedLocalProvider` (public `window.api.providers` preload API + reload for fast fixture setup), `configureProvider` (full Settings UI setup exercised in `model-settings.spec.ts`, `packaged-smoke.spec.ts`, and `real-provider.spec.ts`), and real-endpoint config.
- `utils/chat.ts`: waits for reply, completed action, stop, editability (first text/tool status ≠ completion).
- `utils/appearance.ts`, `utils/edit-keys.ts`, `utils/wait-helpers.ts`, `utils/workspace.ts`: theme, edit keys, readiness, folder-chooser stub.
- `specs/`: user scenarios; helpers never register tests.

## Writing scenarios

Follow [docs/testing.md](../../docs/testing.md). Assert user outcomes with real
internals; never inject replies/tool results via IPC. Verify workspace bytes
alongside UI; stub the folder chooser only at its OS boundary.

Use the default `local-provider.fixture.ts` seeding (`seedLocalProvider`) for
scenarios that do not test provider-creation UI; opt into full Settings UI setup
via `test.use({ providerSetup: 'ui' })` only where the Settings UI flow itself
is under test. Do not leave unattached orphan `.screenshot(...)` calls in specs
(only `app-launch.spec.ts`'s `testInfo.attach` smoke capture and
`electron.fixture.ts`'s failure screenshot are kept).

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
[screenshots](https://playwright.dev/docs/api/class-testinfo#test-info-attach),
child stderr, and `local-provider-errors.txt` on failure.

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

The chat smoke checks assert a nonempty completed reply. The memory lifecycle has a separate paid opt-in. It runs only with both flags below and a configured endpoint. Limit the invocation to one protocol and disable automatic test retries.

```sh
MICO_E2E_REAL_PROVIDER=1 MICO_E2E_REAL_MEMORY=1 pnpm test:e2e --project=real-provider --grep "online memory via openai" --timeout=240000 --retries=0 --output=test-results/memory-live-openai
```

Use `anthropic` in the filter and output directory to test the other protocol. The test creates a synthetic project preference with a random identifier, checks the scope, key and quote before approval, restarts Electron, and tests recall from a new chat. A reviewer checks the original message and edits the record. Fresh chats then test the corrected value, a different workspace and absence after deletion. Read turns cannot call tools. This tests automatic recall, not explicit memory search. The report `online-memory-results.json` contains stage timings and aggregate usage without prompts, answers or credentials. This test uses a directed write prompt and exact answer matching. It does not measure spontaneous learning.

Unconfigured protocols skip.
CI reads `MICO_E2E_API_KEY` from the `e2e` secret and workflow vars.

## Remaining coverage

Not yet covered: release-installer validation, real native dialogs, attachments,
provider discovery, broader theme/scrolling regressions. Local runs do not
replace real-provider checks.

Skill catalog tests follow [docs/testing.md](../../docs/testing.md) owners:
`packages/coding-agent/src/skills/snapshot.test.ts` (discovery/containment),
`src/renderer/components/settings/skills/skills-settings.test.tsx` (settings),
and `tools.spec.ts` / `composer-editing.spec.ts` (`$` invocation).
