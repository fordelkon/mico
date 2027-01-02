# Agent context loading

[简体中文](agent-context-loading.zh-CN.md)

[AGENTS.md](../AGENTS.md) owns the working agreement and task links. For clients without native discovery, open it from the [README](../README.md#development). Claude Code's [AGENTS support](https://code.claude.com/docs/en/memory#agents-md) depends on the client version, mode and ancestor instructions. Check discovery in the actual session. Personal skills and plugins are optional.

## Conditional context

The optional [Claude hook](../.claude/hooks/context.mjs) runs through [project settings](../.claude/settings.json) with Node and `CLAUDE_PROJECT_DIR` in clients that trust and permit it. It handles `Read`, `Edit` and `Write`. It resolves paths and symlink parents, including new files, and ignores targets outside the repository.

| Target | Added context |
| --- | --- |
| Source, package or build files and matching root configuration | [Agent guide](agent-guide.md) |
| `packages/<owner>/src/` in workspace packages | Owning English README from the [task index](../AGENTS.md#task-context) |
| `scripts/eval/` | [Evaluation package](../packages/eval/README.md) |
| Test directories, test/spec files, Electron E2E | [Testing](testing.md) plus the [E2E guide](../tests/e2e/README.md) under `tests/e2e/` |
| CSS | [Styling](styling.md) |
| Source entry points, shared IPC, renderer API, architecture lint | [Design](design.md) |
| Root rules, project skills, Claude hooks/settings, `docs/agent-guide.md` and `docs/agent-context-*` | This guide and the agent guide |

Matches combine. Each document is sent in full once per nonempty session ID, canonical project root, document path and content hash. Empty markers live under the OS temporary directory. The hook leaves source and authorization unchanged. Missing IDs disable deduplication. A direct read skips its own copy and leaves it eligible for a later match because reads can be partial. Edits still receive the applicable contract.

## Fallback

`PreToolUse` informs the next model request. It cannot revise an edit already issued. For shell reads, Codex, disabled hooks or missing project discovery, follow the task links **before** editing. This registration only configures Claude. Keep client trust and permission controls intact.

Read [the frontend skill](../.agents/skills/mico-frontend/SKILL.md) or [the top-down refactor skill](../.agents/skills/top-down-refactor/SKILL.md) directly when discovery fails. Claude aliases live in `.claude/skills/`. Follow external UI references only for matching design work.

## Verification

Run `pnpm exec vitest run scripts/lint/agent-context.test.mjs` for subprocess routing, containment, deduplication and full output, and `pnpm eval --suite harness-lint` for static instruction checks. Both are local. For client injection use independent [fresh-session probes](agent-context-audit.md#independent-checks). Apply [project verification](agent-guide.md#verification) after code edits.
