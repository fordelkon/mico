# CI and release procedures

## Workflow ownership

| Workflow | Responsibility | Trigger | Trust & cost boundary |
| --- | --- | --- | --- |
| `ci.yml` (`CI`) | Scoped validation pipeline: `Workflow checks` (SHA-256-verified `actionlint` v1.7.12), `Dependency review` (PR & merge queue), `Lint & format` (with `.eslintcache`), `Typecheck`, 5-project `Tests / <project>` coverage matrix (with cached Chromium UI browser tests), `Formal & offline evals` ([17 TLA+ model checks](architecture/evaluation-and-verification.md#formal-verification-tla), `harness-lint`, `subsystem-offline`, `negative-control`), `E2E / <os>` (`windows-latest` and `macos-latest`, skipped when `skip_e2e: true`), and the single `CI` aggregate gate | `pull_request`, `push` (`main`), `merge_group`, `workflow_dispatch`, reusable `workflow_call(ref, skip_e2e)` | Read-only (`contents: read`), no secrets, zero paid API cost |
| `release.yml` (`Release`) | Resolve and verify a version tag against `package.json`, run reusable `ci.yml` (`Validate`, with `skip_e2e: true`), build and smoke-test Windows x64 and macOS arm64 installers, attest SLSA build provenance, and publish verified assets with `SHA256SUMS.txt` | `push` (`tags: ['v*']`), `workflow_dispatch(tag)` | `contents: read` for validation and build; write permissions (`contents: write`, `actions: read`, `id-token: write`, `attestations: write`) isolated to `publish` behind `environment: release` |
| `provider-checks.yml` (`Provider checks`) | Real-provider E2E checks against configured paid endpoints, with manual `os`, `protocol`, `include_memory`, and `run_context_live` options | `workflow_dispatch` only | `contents: read`, `environment: e2e` API secrets, billable provider calls |

The three workflows live in [`.github/workflows`](../.github/workflows) and are
separated cleanly by trigger, trust/permissions, and cost. Shared workspace
setup uses `setup-workspace`, which installs pnpm, Node, and workspace
dependencies; jobs and workflows that launch or package Electron (`E2E / <os>`
in `ci.yml`, `provider-checks.yml`, and `release.yml`) opt in with
`electron: 'true'` to cache and verify the Electron runtime binary. `ci.yml`
uses a hardcoded `ci-` concurrency prefix so reusable `workflow_call`
invocations from `release.yml` never collide with `release-*` or `ci-main`
runs. Executable development commands remain defined in
[`package.json`](../package.json), including `build:bundle` for bundling
without re-running `typecheck` in CI jobs that already depend on type checks.

**Evolution boundary:** Keep `ci.yml` strictly read-only (`contents: read`). If
future security tooling requires `security-events: write` (for example,
`zizmor` or CodeQL SARIF upload), `schedule`, or `pull_request_target`, split
it into a dedicated `security.yml` workflow rather than elevating `ci.yml`'s
permissions—doing so would break `release.yml`'s read-only `workflow_call`
trust boundary.

## Change selection and required checks

The shared `select-scope` action classifies changed paths into four boolean
outputs (`code`, `harness`, `workflows`, `deps`) using a shallow pull-request
checkout (`fetch-depth: 2`) or push diff (`fetch-depth: 0`), failing open when
no reliable diff is available. `ci.yml` runs `select-scope` once in a fast
`Scope` job on `ubuntu-latest` before spinning up validation, matrix, or
desktop runners:

- Documentation-only changes set `code=false`, `harness=false`,
  `workflows=false`, and `deps=false`, skipping expensive jobs while the
  required `CI` aggregate gate still succeeds.
- Agent instruction and harness-only changes (`AGENTS.md`, `CLAUDE.md`,
  `.agents/*`, `.claude/*`) set `harness=true` (with `code=false`), running
  `harness-lint` in `Formal & offline evals` while skipping lint/typecheck,
  unit coverage, and Electron E2E.
- GitHub metadata changes under `.github/**` set `workflows=true` and run
  `Workflow checks`. Changes to `.github/workflows/*` or `.github/actions/*`
  also set `code=true`, running both `Workflow checks` and full CI;
  non-workflow repository configuration such as `.github/dependabot.yml` or
  `.github/release.yml` sets `workflows=true` with `code=false`, running
  `Workflow checks` alone.
- Dependency manifest and lockfile changes (`pnpm-lock.yaml`, `package.json`,
  `packages/*/package.json`, `pnpm-workspace.yaml`) set `deps=true`, running
  `Dependency review` on `pull_request` and `merge_group` events alongside
  source checks.
- Source changes set `code=true`, running `Lint & format`, `Typecheck`, all
  five `Tests / <project>` coverage jobs, `Formal & offline evals`, and
  `E2E / <os>`.
- Merge Queue (`merge_group`) runs fail open with all scopes set to `true` for
  full pre-merge execution.
- Release validation (`workflow_call` from `release.yml`) checks the resolved
  tag commit in full with `skip_e2e: true`, since `release.yml`'s `build` job
  runs Electron source regression directly before packaging.

Configure Branch Protection and Merge Queue rules to require the single **`CI`**
aggregate check (`ci` job in `ci.yml`). It strictly enforces exact `success`
versus `skipped` outcomes across every job (`Workflow checks`,
`Dependency review`, `Lint & format`, `Typecheck`, `Tests / <project>`,
`Formal & offline evals`, and `E2E / <os>`), allowing documentation-, harness-,
or metadata-only pull requests that skip unaffected jobs to merge cleanly while
gating code, dependency, and workflow changes across all applicable checks and
platforms. Packaged smoke is a release prerequisite rather than a regular PR
check. Removing or renaming a workflow or job does not update repository rules
automatically.

Each coverage job writes a summary table to `$GITHUB_STEP_SUMMARY` and uploads
its own report. See [coverage gates and local commands](testing.md#coverage-gate)
for source scopes and the relationship between package and application coverage.
Dependabot maintains pinned Action revisions and weekly npm updates (with a
3-day npm cooldown), and `Dependency review` in `ci.yml` guards pull-request
and merge-queue dependency changes.

## Internal application verification

The `E2E / <os>` matrix in `ci.yml` runs source regression on `windows-latest`
and `macos-latest` for pull requests, merge queue runs, and main pushes,
emitting GitHub check annotations alongside HTML and list reports on CI.
Release validation builds and smoke-tests Windows x64 (`windows-latest`) and
macOS arm64 (`macos-15`) applications. Windows
builds are unsigned. macOS builds use ad hoc signing without notarization,
disable hardened runtime for this verification path, and verify bundle
integrity with `codesign --verify --deep --strict`. See
[E2E procedures](../tests/e2e/README.md) for test behavior, artifacts, and
local execution.

The manual Provider checks workflow uses the `e2e` environment. Configure
`MICO_E2E_API_KEY` as a secret and at least one complete endpoint/model variable
pair: `MICO_E2E_OPENAI_BASE_URL` with `MICO_E2E_OPENAI_MODEL`, or
`MICO_E2E_ANTHROPIC_BASE_URL` with `MICO_E2E_ANTHROPIC_MODEL`. Manual dispatch
supports selecting the runner `os` (`windows-latest` or `macos-latest`),
opting into the paid online memory lifecycle test (`include_memory`), and
running the paid `context-live` suite (`run_context_live`) for `protocol`
(`both`, `openai`, or `anthropic`, uploading `context-live-results`). These
checks can incur provider charges.

## Release prerequisites

Create the repository's `release` environment. If it restricts deployment tags,
allow the version tags used for publishing; required reviewers approve only the
final `publish` job (a single approval gate, since `build` holds no signing
secrets). No signing certificates, signing secrets, or separate personal access
token are required. The publishing job uses `GITHUB_TOKEN` with declared
`contents: write`, `actions: read`, `id-token: write`, and
`attestations: write` permissions.

[`electron-builder.release.cjs`](../electron-builder.release.cjs) inherits the
application's base build configuration and derives GitHub update metadata from
the repository, scoping macOS naming rules under `mac` and `dmg` and Windows
naming under `nsis`. Windows installers are unsigned. macOS builds use ad hoc
signing without notarization and disable hardened runtime to avoid Electron
framework library validation failures with ad hoc signatures. Downloaded
applications may show Windows SmartScreen or macOS Gatekeeper warnings.
Automatic GitHub release notes categories are configured in
[`.github/release.yml`](../.github/release.yml).

## Publishing a version

Run `pnpm release 0.0.1-beta.1 --dry-run` to preview the version and tag
offline. This skips repository checks and makes no changes.

For a live release, authenticate with `gh auth login` and use a clean `main`
checkout synced with `origin/main`. The command needs permission to push the
branch and tag to GitHub. **Omitting `--dry-run` starts publication.**

| Command | Target |
| --- | --- |
| `pnpm release 0.0.1-beta.1` | Publish the exact prerelease as `v0.0.1-beta.1` |
| `pnpm release 0.0.1` | Publish the exact stable version as `v0.0.1` |
| `pnpm release beta` | Start the next patch at `-beta.1` or increment the current beta |
| `pnpm release patch` | Increment the patch or promote a prerelease to stable |
| `pnpm release minor` / `pnpm release major` | Apply the corresponding SemVer increment |

Explicit versions accept an optional `v` prefix and can select a lower version.
The command checks for an unused tag and an active workflow. It commits the
root package version if changed, creates an annotated tag, and pushes both
refs atomically. It then watches the matching Release run with `gh` and checks
the published tag, prerelease status, and EXE, DMG, and ZIP assets.

If Git rejects the push, inspect the local commit and tag before retrying.
If monitoring stops after the push, check `gh run list --workflow release.yml`
and `gh release view <tag>` before taking further action. To start Release for
an existing unpublished tag, use
`gh workflow run release.yml --ref <tag> -f tag=<tag>`.

Release resolves the existing tag to an immutable commit and requires the tag to
match that commit's package version. The `Validate` job calls reusable `ci.yml`
against that commit with `skip_e2e: true` (running lint and formatting,
typecheck, 5-project coverage, and formal/offline evals) before `build` runs
`windows-latest` x64 NSIS and `macos-15` arm64 DMG/ZIP builds.
Each `build` job caches `electron-builder` tools, runs `pnpm run build:bundle`
and Electron source regression, packages the platform artifacts, verifies the
macOS `.app` bundle signature with `codesign --verify --deep --strict`, and
runs `packaged-smoke` against the packaged application.

Only the final `publish` job has repository write permission and requires
`release` environment approval. It downloads the current run's verified assets,
checks that the tag still resolves to the validated commit, stages assets into
a flat directory (failing on empty downloads or duplicate filenames), generates
`SHA256SUMS.txt`, issues SLSA build provenance attestations via
`actions/attest-build-provenance`, creates or safely resumes a same-commit
draft with release notes categorized by [`.github/release.yml`](../.github/release.yml),
uploads all staged assets including `SHA256SUMS.txt`, and publishes the release.
After publishing, it reads back the live release via `gh release view` to verify
tag, non-draft and prerelease status, exact byte sizes for every staged asset,
and HTTP 2xx download reachability (failing loudly on any error), then writes a
Markdown release summary table to `$GITHUB_STEP_SUMMARY`. Prereleases are
marked accordingly and do not replace the latest stable release. Runs for the
same tag are serialized without cancellation.

Application smoke tests verify startup and exercised application behavior. They
do not establish installer behavior or downloaded-file Gatekeeper/SmartScreen
acceptance. GitHub publication requires verification in the configured release
environment.
