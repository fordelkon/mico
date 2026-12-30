# CI and release procedures

[简体中文](ci.zh-CN.md) · [Local verification](agent-guide.md#verification) · [Electron testing](../tests/e2e/README.md)

## Workflow ownership

| Workflow | Trigger | Permissions and cost |
| --- | --- | --- |
| [CI](../.github/workflows/ci.yml) | Pull requests, pushes to `main`, merge queue, manual dispatch and reusable calls with `ref` and `skip_e2e` | `contents: read`. Uses offline checks and loopback Electron tests without paid provider calls. |
| [Release](../.github/workflows/release.yml) | A `v*` tag push or manual dispatch with an existing tag | Validation and builds are read-only. Only `publish` receives write permissions in the `release` environment. |
| [Provider checks](../.github/workflows/provider-checks.yml) | Manual dispatch only | `contents: read` and credentials from the `e2e` environment. **Calls can incur provider charges.** |

[Workspace setup](../.github/actions/setup-workspace/action.yml) installs pnpm, selects Node from [`.nvmrc`](../.nvmrc) and runs `pnpm install --frozen-lockfile`. Jobs launching or packaging Electron set `electron: 'true'` to cache and check the runtime binary. [`build:bundle`](../package.json) bundles the app without type-checking it. CI runs type checking as a separate job.

[Electron build configuration](../electron.vite.config.ts) declares a separate [Code Mode worker](../packages/plugin-code-mode/src/sandbox/worker-entry.ts) alongside the main process. Keep the external QuickJS runtime available when packaging. The Grep smoke scenario does not exercise this worker.

Keep reusable CI read-only so Release can call it with the same permissions. Put jobs that need elevated permissions or privileged triggers in a separate workflow. CI cancels superseded runs on the same PR or on `main`. Release serializes runs per tag without cancelling a run in progress.

## Change selection and required checks

[Scope selection](../.github/actions/select-scope/action.yml) compares a PR merge against its first parent when available, with a base comparison as fallback. Pushes use the previous and current commits. Scopes accumulate across changed paths. Renames contribute both the old and new paths.

| Changed paths | Checks selected |
| --- | --- |
| Only `docs/**`, matching READMEs, `CONTRIBUTING.md` or license files | Scope and aggregate gate |
| `AGENTS.md`, `CLAUDE.md`, `.agents/**`, `.claude/**` | Harness lint in **Formal & offline evals** |
| `.github/workflows/**` or `.github/actions/**` | Workflow checks and all code checks |
| Other `.github/**` metadata | Workflow checks only |
| Root or package manifests, `pnpm-lock.yaml`, `pnpm-workspace.yaml` | Code checks plus dependency review on PRs and merge groups |
| Other files, including test and lint scripts | Code checks |

A merge group or missing reliable diff selects all scopes. Dependency review still requires a PR or merge group. Reusable calls with a nonempty `ref` select code and harness only. Release passes the resolved commit and `skip_e2e: true` because its build matrix runs source E2E directly.

Require the **CI** aggregate job in branch protection and merge queue rules. It checks that Scope succeeded, then compares each job with its expected `success` or `skipped` result. Check the summary for scope flags, expected outcomes and actual results. Update repository rules separately when renaming or removing jobs.

## Internal application verification

- **Workflow checks** verifies the pinned `actionlint` archive checksum before checking workflows. **Dependency review** fails at high severity. [Dependabot](../.github/dependabot.yml) checks npm and GitHub Actions weekly with a three-day npm cooldown.
- **Lint & format** runs `pnpm format:check` and `pnpm test:lint`. **Typecheck** runs `pnpm typecheck`.
- **Tests** runs five parallel coverage jobs for the app, agent-core, coding-agent, UI and providers. The [root Vitest configuration](../vitest.config.mts) includes protocol, core, kernel, runtime, all five plugins and eval in the app report. Local `pnpm test:coverage` runs each workspace package separately after the app. See [coverage scopes](testing.md#coverage-gate). The UI job also runs Chromium against Storybook.
- **Formal & offline evals** runs `harness-lint`. For code changes it also runs [TLA+ verification](architecture/evaluation-and-verification.md#formal-verification-tla), `subsystem-offline` and `negative-control`. A failed subsystem probe leaves the other probes and negative controls running. Check `eval-out/subsystem-offline.json` for each status and the metrics from completed probes, including grader calibration, session history and Code Mode replay. The [summary](../scripts/eval/subsystem-offline.mjs) distinguishes `FAIL` from `NOT_RUN`. Either blocks CI. The CLI and CI also require a nonempty selection and exactly one passing negative control per selected scenario in `eval-out/negative-control.json`.
- **E2E** bundles and runs `pnpm test:e2e --project=electron` on `windows-latest` and `macos-latest` when code checks are enabled and E2E is not skipped. CI retains coverage reports, available eval reports and UI or Electron failure evidence for seven days.

### Manual provider checks

In the `e2e` environment configure `MICO_E2E_API_KEY` as a secret and at least one complete endpoint/model pair as variables. See [credentials and isolation](../tests/e2e/README.md#real-provider-checks). The workflow requires configuration before running `real-provider` on the selected Windows or macOS runner.

**Every configured protocol is eligible for paid chat checks.** `include_memory` adds the online memory lifecycle. The `protocol` input only filters the optional `run_context_live` evaluation. Its default `both` requires both endpoint/model pairs. When enabled, available live reports are uploaded as `context-live-results`. CI retries may repeat billable requests.

## Release prerequisites

Configure the repository's `release` environment to allow version tags. If reviewers are required, they gate only the final publish job. It uses `GITHUB_TOKEN` with `contents: write`, `actions: read`, `id-token: write` and `attestations: write`. The workflow requires no personal access token or signing certificate.

[Release configuration](../electron-builder.release.cjs) extends [the base builder configuration](../electron-builder.yml) and requires `GITHUB_REPOSITORY` in `owner/repo` form. Windows builds are unsigned. macOS uses ad hoc signing with hardened runtime and notarization disabled. Downloaded files may trigger SmartScreen or Gatekeeper. Smoke tests exercise packaged apps directly. Installer execution and downloaded-file acceptance remain unverified.

The [Windows package](../electron-builder.yml) ships the matching Microsoft MXC binaries under `resources/mxc/bin/<arch>`. The [packaging hook](../scripts/prune-native-prebuilds.cjs) checks the runtime and the matching unpacked Koffi addon. These files enable probing. Host support and the requested policy determine whether a process can run.

## Publishing a version

Preview the target offline with `pnpm release beta --dry-run`. The [release script](../scripts/release.mjs) reads the root version and skips repository checks and writes in preview mode.

**Omitting `--dry-run` starts publication.** For a live release, authenticate GitHub CLI and use clean `main` synchronized with `origin/main`, a single GitHub push URL, and permission to push both branch and tag.

| Argument to `pnpm release` | Target |
| --- | --- |
| `1.2.3-beta.1` or `v1.2.3` | Exact canonical version, including a possible downgrade. Build metadata is rejected. |
| `beta` | Start a beta or increment the current beta |
| `patch` | Increment the patch or promote a prerelease to stable |
| `minor` or `major` | Corresponding SemVer increment |

The script checks that the tag is unused locally and remotely and the workflow is active. It commits a changed root version, creates an annotated tag, pushes both refs atomically and watches the matching Release run. It checks the published tag, prerelease status and EXE, DMG and ZIP assets.

1. **Validate version** resolves the tag to a commit and checks it against that commit's package version. **Validate** runs reusable CI on the resolved commit.
2. **Build** runs source regression before packaging Windows x64 NSIS on `windows-latest` and macOS arm64 DMG/ZIP on `macos-15`. It verifies macOS with `codesign --verify --deep --strict`, runs [packaged smoke](../tests/e2e/README.md#packaged-application-smoke) and retains release assets for 14 days. Failure evidence, including any smoke log, is retained for seven days.
3. **Publish** rechecks the tag, downloads this run's assets, rejects an empty set or conflicting names, generates `SHA256SUMS.txt` and attests build provenance. It creates a draft with [generated notes](../.github/release.yml) or resumes a draft targeting the exact same commit. Prereleases leave the latest stable release unchanged.
4. After publication it checks metadata, each staged asset's name and size, and download reachability using HEAD with a range request fallback for HTTP 405. The summary reports SHA-256 values computed on the staged files. A reachability check does not verify downloaded bytes.

If the push fails, inspect the local commit and tag before retrying. If monitoring or verification fails after the push, check `gh run list --workflow release.yml` and `gh release view <tag>` first. A release may already be public. To dispatch for an existing unpublished tag, use `gh workflow run release.yml --ref <tag> -f tag=<tag>`.
