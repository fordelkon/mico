# Agent Guide

[简体中文](agent-guide.zh-CN.md)

## Verification

Use the root [pnpm scripts](../package.json).

- After code changes run `pnpm lint` (autofix and format), `pnpm typecheck`, `pnpm test:lint` (check only) and `pnpm test`. Review fixes for scope and preserve user work.
- Add `pnpm build` for build, Vite, electron-vite or dependency changes.
- Report failures and gaps. Keep actionable output and rerun at normal verbosity if needed. Claim only verified results. Required checks must pass before reporting completion.

## Working Method

1. Follow the [task index](../AGENTS.md#task-context). Read available READMEs in the target directory and its parents. For implementation use one language and the relevant root sections.
2. Trace the caller, owner and tests. Check facts against source, manifests and workflows. Use the [architecture index](architecture/README.md) across packages. Open generated diagrams only for diagram work.
3. Fix the owner and direct dependents. Remove only newly obsolete code. Add instructions only when tooling cannot enforce a recurring constraint.
4. Review scope, verify behavior and report assumptions, evidence and gaps.

For docs, check links, anchors, source paths and language pairs. [Regenerate changed diagrams](diagrams/archify/optimization-prompts.md). For [hook checks](agent-context-loading.md#verification), distinguish subprocess output from client injection.

## Development

Use [setup and startup](../README.md#get-started) for installation. [CI and release](ci.md) explains when additional suites run.
