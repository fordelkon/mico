# ADR-010: Minimal agent kernel and composable capability plugins

[简体中文](010-minimal-agent-kernel-and-plugins.zh-CN.md) · [Layered harness](../architecture/layered-harness.md)

- Status: Superseded by [ADR-011](011-unified-coding-agent-and-code-mode.md)
- Date: 2026-12-30

> **Superseded:** [ADR-011](011-unified-coding-agent-and-code-mode.md) retains ADR-010's L0–L1 foundation purification (`@mico/protocol`, banning `ai`/`@ai-sdk/*` below Electron, zero-third-party `@mico/agent-core`) while replacing the five peer `@mico/plugin-*` packages, `@mico/agent-runtime`, and the unused `KernelAgentSession` harness with a 7-package architecture: standalone `@mico/code-mode` strictly below a single cohesive `@mico/coding-agent`. The original record below is preserved as history.

## Context

Over time, `@mico/coding-agent` accumulated ~100k prod LoC and 180+ root exports by coupling session lifecycle, workspace tools, taint governance, Code Mode QuickJS sandboxing, subagent orchestration, skills/MCP/memory retrieval, and frontier extensions inside a single package. Headless sessions had to pull `quickjs-emscripten`, `@microsoft/mxc-sdk`, and `yaml`, while Vercel `ai` SDK types (`UIMessageChunk`, `ProviderMetadata`) leaked down into L0–L2 workspace packages. Keeping the minimal kernel and legacy `CodingAgent` inside the same package also prevented plugin packages from physically owning their implementations without creating a workspace cycle.

## Decision

1. **Purify L0–L1 foundations**: Own `ProviderStreamChunk`, `AgentStreamChunk`, `TurnStreamChunk`, `ProviderMetadata`, `canonicalizeJson`, `PROJECT_SKILL_ROOT_SPECS`, `IfcTaintFlags`, `EgressProxyDecision`, and `CallMcpToolOutputSchema` inside `@mico/protocol`; forbid `ai` and `@ai-sdk/*` across all workspace packages below the Electron host via `architecture/process-imports`; remove third-party runtime dependencies (`zod`, `ai`) from `@mico/agent-core` and add ergonomic `runAgent()`, `createToolExecutor()`, and `generateText()`.
2. **Converge `@mico/coding-agent` into the single pure 6-concept minimal kernel** (86 prod files / ~23.6k LoC):
   - Physically owns the minimal kernel closure (`packages/coding-agent/src/`): `createSession` / `KernelAgentSession`, 7-method `KernelSessionStore` (memory/JSONL + desktop SQLite adapter `createSqliteKernelSessionStore` in historical `src/main/ai/session/kernel-adapter.ts`), `defineTool` / `KernelToolRegistry`, monotone `PolicyGate`, Ring-1 prefix-immutable `KernelContextPipeline`, `AgentPlugin` / `defineStateKey`, core workspace tools (`Read`, `Write`, `Edit`, `Glob`, `Grep`, unsandboxed `Bash`), shared leaf primitives exported via `@mico/coding-agent/primitives` (`path-policy`, `secret-redactor`, `hybrid-bm25`, `outline`, `snapshot`, `context-estimator`, `compaction`, `file-content-tracker`, `file-mutation-queue`, `file-activity`, `syntax-check`, `tools/execution/{batch,compose,interceptors}`, `extensions/{runner,step-projection}`, `schema-to-ts`, `pausable-clock`), `@mico/coding-agent/testing` (`createKernelTestHarness`), and kernel TLA+ models (`DurableJournal`, `FileMutationQueue`, `SessionTree`, `ToolBatchWindow`).
   - Strictly **zero `quickjs-emscripten`, zero `@microsoft/mxc-sdk`, zero `yaml`, zero `@mico/plugin-*`, and zero `@mico/agent-runtime`** dependencies.
3. **Physically own 100% of domain implementations and heavy dependencies in five `@mico/plugin-*` workspace packages** (each depends ONLY on `@mico/coding-agent`, `@mico/agent-core`, `@mico/ai-providers`, `@mico/protocol` — ZERO cross-plugin imports and ZERO `@mico/agent-runtime` imports):
   - `@mico/plugin-governance` (46 prod files / ~18.4k LoC, owns `@microsoft/mxc-sdk`): `ToolRegistry`, `policy/*` (incl. `auto-classifier`), `shell/*` AST analyzers, `egress-proxy`, `sandbox-posture`, OS sandboxes (`bwrap`, `seatbelt`, `mxc`, toolchains), and `createGovernancePlugin`.
   - `@mico/plugin-code-mode` (28 prod files / ~12.1k LoC, owns `quickjs-emscripten` + Electron `code-mode-worker` entrypoint + `CodeMode*` TLA+ models): QuickJS worker pool, replay runner, SDK generator, nested runner, `RunCode`, `PlanEdits` / `ApplyEditPlan`, and `createCodeModePlugin`.
   - `@mico/plugin-context` (43 prod files / ~13.8k LoC, pure TS + `zod`): `TurnObservations`, compression pipeline (`budget-projection`, `ingest-caps`, `sawtooth-eviction`, `snip-and-archive`, `tool-shortener`), `world-state/*` projection blocks/diffs/traces, `ContextBuilder`, `provider-input`, `optional-input`, `replay-anchors`, `task-progress-tool` (decoupled via structural `TaskProgressMemoryChecker`), log/smart crushers, `FoldableSpans`, `ReadToolResult`, `FoldContext`, all 9 `verification/*` modules, all 10 Frontier Harness extensions, and `createContextPlugin`.
   - `@mico/plugin-knowledge` (25 prod files / ~6.2k LoC, owns `yaml`): `skills/*`, `memory/*`, `mcp-tools` (with standalone `ts_stub` renderer), MCP annotation gate, `memory-tools`, `skill-tools`, `save-skill`, `agent-instructions`, `workspace/sources`, `active-tools`, `checkYamlSyntax`, and `createKnowledgePlugin`.
   - `@mico/plugin-subagents` (36 prod files / ~16.3k LoC, pure TS + `zod`, owns `Subagent*` & `WorktreeMergeGate` TLA+ models): recursive `createSession()` `createSubagentsPlugin`, full workspace isolation subsystem (`FileLeaseRegistry`, `WorktreePool`, `PatchTransaction`, `.worktreeinclude`), `task-graph-tool`, and the full 16-file `orchestration/*` coordinator/runner/mailbox/budget/compaction engine decoupled via structural DI ports (`SubagentToolRegistry`, `SubagentObservationStore`, `SubagentShellAnalyzer`, `createChildRunCodeTool`).
4. **Isolate only the non-mirrored batteries-included composition layer in `@mico/agent-runtime`** (40 prod files / ~13.7k LoC, zero heavy direct deps, owns `CompactionTurnAdmission`, `FollowUpQueue`, `HeadlessTurnAdmission`, `SteeringQueue` TLA+ models):
   - Holds ONLY top-level runtime composition (`runtime/*`, `presets/*`, `presentation/*`, `models/*`, `prompt/title-instructions.ts`, `session/memory-session-store.ts`, `ports/thread-store.ts`, `bridges/index.ts`) and cross-plugin integration tests (`tests/`), with zero mirrored domain directories (`context/`, `tools/`, `extensions/`, `workspace/`, `governance/`, `agents/`, `kernel/`).
   - Composes `@mico/coding-agent` + all five `@mico/plugin-*` packages for desktop `SessionHost`, `@mico/eval`, and `scripts/eval`.
5. **Enforce the 3-tier acyclic DAG mechanically**: `architecture/process-imports` guarantees `coding-agent` cannot import `plugin-*` or `agent-runtime`, `plugin-*` cannot import sibling `plugin-*` or `agent-runtime`, and only `agent-runtime` / `main` / `eval` compose across plugins.

## Consequences

- `@mico/coding-agent` is once again the single canonical slim kernel package (no duplicate `agent-kernel` / `coding-agent` directory mirror), usable directly with only the `@mico/plugin-*` packages a host needs and without pulling QuickJS, MXC, or YAML.
- Every capability plugin is a genuinely deep, independently typechecked and tested workspace package (1,100+ standalone plugin tests) with zero cross-plugin coupling.
- Existing desktop `SessionHost` durability, 27 TLA+ formal models (colocated beside their owning packages), and offline/live eval suites remain 100% green while desktop can converge incrementally onto `@mico/coding-agent` + plugins via `kernel-adapter.ts`.

## Rejected alternatives

- **Keeping kernel + legacy `CodingAgent` in one package with thin plugin wrappers**: Forces a circular dependency deadlock and traps heavy dependencies inside `@mico/coding-agent`.
- **Keeping two parallel packages (`@mico/agent-kernel` + full `@mico/coding-agent`) with mirrored `tools/`, `context/`, `extensions/`, `workspace/` trees**: Splits ownership of the same conceptual layer across two sibling packages and leaves ~33k LoC of domain code stranded in the composition layer.
- **Moving legacy `CodingAgent` directly into `src/main/ai/`**: Blocked because `@mico/eval` cannot import `src/main/` without breaking Electron isolation.

## Evidence paths

[`@mico/coding-agent`](../../packages/coding-agent/src/index.ts) · [`architecture/process-imports`](../../scripts/lint/architecture.mjs)

Historical paths removed in [ADR-011](011-unified-coding-agent-and-code-mode.md): `packages/plugin-governance/src/index.ts`, `packages/plugin-code-mode/src/index.ts`, `packages/plugin-subagents/src/index.ts`, `packages/plugin-knowledge/src/index.ts`, `packages/plugin-context/src/index.ts`, `packages/agent-runtime/src/index.ts`, `packages/agent-runtime/src/bridges/index.ts`, `src/main/ai/session/kernel-adapter.ts`.
