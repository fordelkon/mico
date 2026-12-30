# ADR-011: Unified coding-agent harness and standalone Code Mode substrate

[简体中文](011-unified-coding-agent-and-code-mode.zh-CN.md) · [Layered harness](../architecture/layered-harness.md)

- Status: Accepted (supersedes [ADR-010](010-minimal-agent-kernel-and-plugins.md))
- Date: 2026-12-31

## Context

[ADR-010](010-minimal-agent-kernel-and-plugins.md) succeeded in purifying L0–L1 (`@mico/protocol` owning wire stream/taint/egress types, forbidding `ai`/`@ai-sdk/*` below Electron, and making `@mico/agent-core` zero-third-party) and proved that QuickJS Code Mode can be cleanly isolated. However, splitting the harness into a separate `KernelAgentSession` kernel, five peer `@mico/plugin-*` packages (`governance`, `code-mode`, `context`, `knowledge`, `subagents`), and an `@mico/agent-runtime` composition layer produced structural overhead without genuine modularity:

- **Zero production callers for the second kernel.** Desktop `SessionHost`, `@mico/eval`, and `scripts/eval` all continued running on `CodingAgent` and `createAgentSession`, leaving `KernelAgentSession` and `kernel-adapter.ts` without a single production caller.
- **Nominal plugins over tightly coupled core domains.** Only 0.95% of the code across the five `@mico/plugin-*` packages lived in `plugin.ts` adapters; ~99% was first-party harness domain logic that had to compose tightly at runtime.
- **Inverted DAG and artificial glue.** Placing peer `plugin-*` packages *above* `@mico/coding-agent` with a zero-cross-plugin constraint forced an `@mico/agent-runtime` `bridges/` glue layer, an oversized `primitives.ts` barrel leaking 496 internal symbols from `@mico/coding-agent`, triple-duplicated approval types across kernel/governance/runtime, duplicate shell and verification-receipt parsers, and 30 cross-domain test suites evicted from their owning modules into `packages/agent-runtime/tests/`.
- **Terminology collision.** Modeling built-in harness subsystems as `@mico/plugin-*` blurred internal architecture with future user-installable extension packages.

## Decision

1. **Retain L0–L1 purity.** Keep `@mico/protocol` (zero-Zod `.` + `./schemas`), `@mico/ai-providers` (L0), and `@mico/agent-core` (L1 zero-third-party model loop and execution contracts) unchanged and Electron/`ai`-SDK-free.
2. **Flip the DAG to match `pi` and `codex` — extract only `@mico/code-mode` below `@mico/coding-agent`.**
   - Converge the workspace to **7 packages**: `@mico/protocol`, `@mico/ai-providers`, `@mico/agent-core`, `@mico/code-mode`, `@mico/coding-agent`, `@mico/eval`, and `@mico/ui`.
   - Place [`@mico/code-mode`](../../packages/code-mode/src/index.ts) (L2) strictly *below* `@mico/coding-agent` as the sole heavy, worker-isolated QuickJS-WASM runtime substrate: worker pool, stateless-per-epoch approval replay runner, SDK generator, `schema-to-ts`, `pausable-clock`, the [`@mico/code-mode/worker`](../../packages/code-mode/src/sandbox/worker-entry.ts) entrypoint bundled by Electron (`code-mode-worker`), and colocated `CodeModeApprovalReplay.tla` / `CodeModeReplyOrder.tla` models. It depends only on `@mico/protocol`, `@mico/ai-providers`, `quickjs-emscripten`, and `zod`, with **zero `@mico/coding-agent` or `@mico/agent-core` dependencies**.
3. **Consolidate the agent harness into a single cohesive `@mico/coding-agent` (L3) with mechanical internal layer guards.**
   - Unify `CodingAgent`, `createAgentSession`, `AgentSession`, workspace tools, governance (policy, shell AST, sandbox posture, OS sandboxes), context/observations/verification, skills/memory/MCP contracts, extensions, subagent isolation/orchestration, session stores, and all 12 colocated harness TLA+ models inside `@mico/coding-agent` — with **zero `quickjs-emscripten` dependency**, zero duplicate `KernelAgentSession` harness, zero `bridges/`, and zero `primitives.ts` mega-barrel.
   - Colocate the 30 previously evicted cross-domain test suites beside their owning modules under `packages/coding-agent/src/`.
   - Enforce strict one-way internal layers mechanically in [`scripts/lint/architecture.mjs`](../../scripts/lint/architecture.mjs): leaf directories (`ports/`, `governance/ports/`, `search/`, `security/`, `memory/`, `workspace/outline/`) remain independent of upper layers; `skills/`, `workspace/`, `prompt/`, `governance/`, `models/`, `presentation/`, `context/`, `session/`, `tools/`, `extensions/`, `agents/`, `runtime/`, and `presets/` compose unidirectionally; and internal modules cannot import their package entry barrels.
4. **Preserve desktop non-session decoupling through narrow leaf sub-exports.**
   - Export only `.`, `./knowledge`, `./sandbox`, and `./testing` from `@mico/coding-agent`.
   - Enforce via `architecture/process-imports` that non-session desktop adapters (`src/main/ai/{workspace,memory,mcp}`, `src/main/desktop`, `src/main/ipc/handlers`) consume only [`@mico/coding-agent/knowledge`](../../packages/coding-agent/src/knowledge.ts), [`@mico/coding-agent/sandbox`](../../packages/coding-agent/src/sandbox.ts), or `@mico/protocol` (never `@mico/code-mode` or the root `@mico/coding-agent` runtime), while `src/main/ai/session/` composes the full runtime.
5. **Reserve "Plugin" for future user-installable extension packages.** Internal harness capabilities compose through typed directories and the single `Extension` hook runner (`defineExtension` / [`ExtensionRunner`](../../packages/coding-agent/src/extensions/runner.ts)) rather than faux peer workspace packages.

## Consequences

- One canonical agent runtime (`CodingAgent` / `createAgentSession`), one approval and taint contract, one shell and verification-receipt parser set, and 7 workspace packages with a strictly acyclic top-down dependency graph.
- QuickJS-WASM and strip-only `worker_threads` constraints stay physically isolated in `@mico/code-mode`, while `@mico/coding-agent` remains free of `quickjs-emscripten` and enforces internal layering at lint time without cross-package bridge ceremony.
- All 27 TLA+ formal models (3 in `agent-core`, 1 in `ai-providers`, 2 in `code-mode`, 12 in `coding-agent`, 9 in `src/`) and all unit test suites are colocated beside their owners.
- Trade-off: `@mico/coding-agent` directly depends on `@microsoft/mxc-sdk`, `@vscode/ripgrep`, and `yaml` for Node hosts; desktop non-session adapters stay decoupled from runtime assembly through the lint-guarded `./knowledge` and `./sandbox` leaf entrypoints rather than separate packages.

## Rejected alternatives

- **Keeping ADR-010's 5 peer `@mico/plugin-*` packages + `@mico/agent-runtime`**: Maintained an unused second kernel, 496-symbol `primitives.ts` leakage, `bridges/` glue, duplicated contracts, and 30 displaced test suites with zero independent external callers.
- **Merging QuickJS Code Mode back into `@mico/coding-agent` (6 packages)**: Pulled `quickjs-emscripten` and strip-only `worker_threads` requirements into `@mico/coding-agent`, breaking independent sandbox reuse and clean Electron worker bundling.
- **Extracting every internal subsystem (`governance`, `context`, `subagents`, `knowledge`) into bottom-layer packages below `coding-agent`**: Recreated cross-package version and contract churn for tightly evolving internal harness domains that are enforced with lower friction by directional lint rules inside `@mico/coding-agent`.

## Evidence paths

[`@mico/code-mode`](../../packages/code-mode/src/index.ts) · [`code-mode/worker`](../../packages/code-mode/src/sandbox/worker-entry.ts) · [`@mico/coding-agent`](../../packages/coding-agent/src/index.ts) · [`@mico/coding-agent/knowledge`](../../packages/coding-agent/src/knowledge.ts) · [`@mico/coding-agent/sandbox`](../../packages/coding-agent/src/sandbox.ts) · [`@mico/coding-agent/testing`](../../packages/coding-agent/src/testing.ts) · [`CodingAgent`](../../packages/coding-agent/src/runtime/coding-agent.ts) · [`createAgentSession`](../../packages/coding-agent/src/presets/create-agent-session.ts) · [`ExtensionRunner`](../../packages/coding-agent/src/extensions/runner.ts) · [`CodeModeApprovalReplay.tla`](../../packages/code-mode/models/CodeModeApprovalReplay.tla) · [`electron.vite.config.ts`](../../electron.vite.config.ts) · [`architecture/process-imports`](../../scripts/lint/architecture.mjs)
