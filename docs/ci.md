# CI and release procedures

## Workflow ownership

| Workflow | Responsibility | Trigger |
| --- | --- | --- |
| `workflows.yml` | Validate GitHub Actions with actionlint | Pull requests and main pushes affecting `.github/`; manual |
| `lint.yml` | Independent formatting and lint checks | Pull requests, main pushes, manual, reusable release validation |
| `typecheck.yml` | Workspace type checks | Pull requests, main pushes, manual, reusable release validation |
| `test.yml` | Parallel coverage checks for the app and four packages, [12 TLA+ model checks](architecture/evaluation-and-verification.md#formal-verification-tla) and UI browser tests | Pull requests, main pushes, manual, reusable release validation |
| `e2e.yml` | Source regression on Windows and macOS | Pull requests, main pushes, manual |
| `provider-checks.yml` | Tests against configured paid provider endpoints | Manual only |
| `release.yml` | Validate a version tag, build installers, verify applications, and publish assets | Version-tag pushes; manual for an existing tag |

The workflows live in [`.github/workflows`](../.github/workflows).
Dependency installation and Electron runtime verification use the shared
`setup-workspace` action. Executable development commands remain defined in
[`package.json`](../package.json).

## Change selection and required checks

The shared `select-scope` action examines changed paths. Documentation-only
changes skip expensive steps while allowing required jobs to finish successfully.
Unit-test and lint configuration changes run source checks without packaging.
E2E source scenarios run the Electron regression matrix. Packaged smoke runs in
the release workflow and remains available for local verification.
Release validation always checks the resolved tag commit in full.

Configure branch protection to require `Formatting`, `Lint`, `Typecheck`, and
`Tests` (the aggregate result of all five coverage jobs). When protecting
end-to-end verification, require the job names defined by the E2E workflow
(`E2E / <os>`). Packaged smoke is a release prerequisite rather than a regular
PR check. Removing or renaming a workflow does not update repository rules
automatically.

Each coverage job uploads its own report. See [coverage gates and local commands](testing.md#coverage-gate) for source scopes and the relationship between package and application coverage.
Pinned Action revisions are maintained through Dependabot.

## Internal application verification

The E2E workflow runs source regression on Windows and macOS for pull requests
and main pushes. Release validation builds and smoke-tests Windows x64 and macOS
arm64 applications. These internal builds are not releases. Windows builds are
unsigned. macOS builds use ad hoc signing without notarization and disable
hardened runtime for this verification path.
See [E2E procedures](../tests/e2e/README.md) for test behavior, artifacts, and
local execution.

The manual Provider checks workflow uses the `e2e` environment. Configure
`MICO_E2E_API_KEY` as a secret and at least one complete endpoint/model variable
pair: `MICO_E2E_OPENAI_BASE_URL` with `MICO_E2E_OPENAI_MODEL`, or
`MICO_E2E_ANTHROPIC_BASE_URL` with `MICO_E2E_ANTHROPIC_MODEL`.
These checks can incur provider charges.

## Release prerequisites

Create the repository's `release` environment. If it restricts deployment tags,
allow the version tags used for publishing; required reviewers must approve the
build and publish jobs. No signing certificates, signing secrets, or separate
personal access token are required. The publishing job uses `GITHUB_TOKEN` with
its declared repository write permission.

[`electron-builder.release.cjs`](../electron-builder.release.cjs) inherits the
application's base build configuration and derives GitHub update metadata from
the repository. Windows installers are unsigned. macOS builds use ad hoc signing
without notarization and disable hardened runtime to avoid Electron framework
library validation failures with ad hoc signatures. Downloaded applications may
show Windows SmartScreen or macOS Gatekeeper warnings.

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
match that commit's package version. Formatting, lint, type checks, and coverage
must pass before Windows x64 NSIS and macOS arm64 DMG/ZIP builds run. Each platform
also runs source regression and smoke tests against the packaged application.

Only the final publishing job has repository write permission. It downloads the
current run's verified assets, checks that the tag still resolves to the validated
commit, creates a draft, uploads assets, and publishes it. A retry can resume a
draft targeting the same commit; it rejects an already published release.
Prereleases are marked accordingly and do not replace the latest stable release.
Runs for the same tag are serialized without cancellation.

Application smoke tests verify startup and exercised application behavior. They
do not establish installer behavior or downloaded-file Gatekeeper/SmartScreen
acceptance. GitHub publication requires verification in the configured release
environment.
