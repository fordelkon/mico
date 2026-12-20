# CI and release procedures

## Workflow ownership

| Workflow | Responsibility | Trigger |
| --- | --- | --- |
| `workflows.yml` | Validate GitHub Actions with actionlint | Pull requests and main pushes affecting `.github/`; manual |
| `lint.yml` | Independent formatting and lint checks | Pull requests, main pushes, manual, reusable release validation |
| `typecheck.yml` | Workspace type checks | Pull requests, main pushes, manual, reusable release validation |
| `test.yml` | Parallel application, agent-core, coding-agent, UI, and provider coverage tests with TLA verification | Pull requests, main pushes, manual, reusable release validation |
| `e2e.yml` | Source regression on Windows and macOS, with optional manual packaged smoke | Pull requests, main pushes, manual |
| `provider-checks.yml` | Tests against configured paid provider endpoints | Manual only |
| `release.yml` | Validate a version tag, build installers, verify applications, and publish assets | Version-tag pushes; manual for an existing tag |

The workflows live in [`.github/workflows`](../.github/workflows).
Dependency installation uses the shared `setup-workspace` action. Executable
development commands remain defined in [`package.json`](../package.json).

## Change selection and required checks

The shared `select-scope` action examines changed paths. Documentation-only
changes skip expensive steps while allowing required jobs to finish successfully.
Unit-test and lint configuration changes run source checks without packaging.
E2E source scenarios run the Electron regression matrix. Packaged smoke is
manual-only in `e2e.yml` and remains required in the release workflow.
Release validation always checks the resolved tag commit in full.

Configure branch protection to require `Formatting`, `Lint`, `Typecheck`, and
`Tests` (the aggregate result of all five coverage jobs). When protecting
end-to-end verification, require the job names defined by the E2E workflow
(`E2E / <os>`). Packaged smoke runs as a release prerequisite and as an explicit
manual check. Removing or renaming a workflow does not update repository rules
automatically.

Each coverage job uploads its own report. See [coverage gates and local commands](testing.md#coverage-gate) for source scopes and the relationship between package and application coverage.
Pinned Action revisions are maintained through Dependabot.

## Internal application verification

The E2E workflow runs source regression on Windows and macOS for pull requests
and main pushes. Its packaged smoke matrix is manual-only to avoid rebuilding
two applications on every source change. Release validation always builds and
smoke-tests Windows x64 and macOS arm64 applications. These internal builds are
not releases. Windows builds are unsigned. macOS builds use ad hoc signing
without notarization and disable hardened runtime for this verification path.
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

1. Update `package.json` to the intended version and commit the release inputs.
2. Create and push the matching tag, such as `v1.0.0` or `v1.0.0-beta.1`.
3. Alternatively, dispatch Release with an existing matching version tag.
4. Review workflow results and the published release assets.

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
