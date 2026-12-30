# Repository Instructions

## Working Agreement

- Use Chinese for conversation and English for code, comments, documentation, UI strings and commits. Keep Simplified Chinese guides in sync.
- Inspection requests authorize reporting only. Change requests authorize the root-cause fix, its direct dependents, and relevant verification within scope.
- Ground before asking: inspect the relevant source first. Ask only for unresolved material ambiguity, missing access, material scope expansion, or unauthorized high-impact action. Continue authorized work that does not depend on the answer.
- State the intended outcome, material assumptions, and completion evidence. Preserve unrelated user changes; keep implementation within the authorized contract.

## Completion

Reuse existing pnpm scripts from [package.json](package.json). Follow [verification](docs/agent-guide.md#verification), including `pnpm test` for code changes. Report behavior, outcomes and gaps. Partial checks do not establish aggregate success.

## Files and Commits

- Regenerate `out/`, `dist/` and diagram outputs. Check `build/` for source assets and packaging configuration before editing.
- Leave vendored `tools/` untouched during unrelated work.
- Write focused, independently reviewable commits in `type(scope): summary` form. Use a specific lowercase kebab-case scope matching history.

## Task Context

Read the [working method](docs/agent-guide.md#working-method) before editing. Use the relevant links below for shell reads or clients without the [optional hook](.claude/hooks/context.mjs).

- **Package guides** — [protocol types and schemas](packages/protocol/README.md), [providers and discovery](packages/ai-providers/README.md), [model loop and text generation](packages/agent-core/README.md), [kernel and extensions](packages/coding-agent/README.md), plugins ([governance](packages/plugin-governance/README.md), [code-mode](packages/plugin-code-mode/README.md), [context](packages/plugin-context/README.md), [knowledge](packages/plugin-knowledge/README.md), [subagents](packages/plugin-subagents/README.md)), [agent runtime](packages/agent-runtime/README.md), [evals and test harness](packages/eval/README.md) or [shared UI](packages/ui/README.md).
- **Boundaries, public APIs and imports** — [design](docs/design.md) and [architecture index](docs/architecture/README.md).
- **Desktop** — [lifecycle, IPC, renderer stores and chat](docs/architecture/desktop-host.md), [main AI services](src/main/ai/README.md).
- **Turns** — [host integration and session trees](docs/architecture/layered-harness.md), [steering, queues and retries](docs/architecture/session-runtime.md).
- **State** — [SQLite, leases, CAS and recovery](docs/architecture/storage-and-durability.md), [context, folding, compaction and memory](docs/architecture/context-and-memory.md).
- **Tools** — [workspace, RunCode, subagents, sandbox, skills, MCP and authorization](docs/architecture/tools-skills-mcp.md).
- **Tests and review** — [testing](docs/testing.md), [Electron isolation and credentials](tests/e2e/README.md), [TLA+](docs/architecture/evaluation-and-verification.md#formal-verification-tla).
- **Frontend** — [UI behavior, CSS and themes](docs/styling.md), [design skill](.agents/skills/mico-frontend/SKILL.md).
- **Setup** — [startup](README.md#get-started), [workspace configuration](pnpm-workspace.yaml), [CI and release](docs/ci.md).
- **Docs and errors** — [copy and documentation](docs/contributing.md). For diagram changes use [regeneration and checks](docs/diagrams/archify/optimization-prompts.md).
- **Agent instructions, skills and hooks** — [loading](docs/agent-context-loading.md) and [review](docs/agent-context-audit.md).
