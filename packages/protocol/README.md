# @mico/protocol

[简体中文](README.zh-CN.md)

Mico shares cross-boundary data contracts between the desktop, agent runtime, provider adapters, and evaluation code through two [public entries](package.json). Choose an entry by what the caller needs.

| Entry | Contents | Consumers |
| --- | --- | --- |
| [`@mico/protocol`](src/index.ts) | Zero-Zod pure TypeScript types, constants, and Zod-free helpers across all domain folders ([primitives](src/primitives/), [reasoning](src/reasoning/), [permissions](src/permissions/), [knowledge](src/knowledge/), [tools](src/tools/), [subagents](src/subagents/), [context](src/context/), [planning](src/planning/), [conversation](src/conversation/), [config](src/config/)) | All layers, including preload, renderer, browser, and Node. Zero external production dependencies. |
| [`@mico/protocol/schemas`](src/schemas.ts) | Strictly runtime Zod schemas and schema builders from colocated `*.schema.ts` modules. Does not re-export pure root symbols—import types, constants, and pure helpers from `@mico/protocol`. | Main, shared IPC contracts, `@mico/code-mode`, `@mico/coding-agent`, and `@mico/eval`. Forbidden in preload and renderer production bundles. |

## Domain-First 5-Tier Layout

Internal modules follow a strict acyclic 5-tier DAG (`P4 → P3 → P2 → P1 → P0`) enforced by [`architecture/process-imports`](../../scripts/lint/architecture.mjs). Runtime Zod schemas are colocated in `*.schema.ts` files next to their pure contract modules.

| Tier | Folders / files | Responsibility |
| --- | --- | --- |
| **P4 · Entrypoints** | [`src/index.ts`](src/index.ts), [`src/schemas.ts`](src/schemas.ts), [`src/__tests__/protocol-boundary.schema.test.ts`](src/__tests__/protocol-boundary.schema.test.ts) | Public pure root, schemas-only barrel, and cross-entry boundary/parity tests. |
| **P3 · Composed Workflows & Config** | [`src/planning/`](src/planning/), [`src/conversation/`](src/conversation/), [`src/config/`](src/config/) | Task progress handoff, task graph DAG & engine, provider stream chunks, chat messages, turns, steering, sessions, and pure agent defaults. |
| **P2 · Composite Domains** | [`src/subagents/`](src/subagents/), [`src/context/`](src/context/) | Subagent records/profiles/tools, context input budgets, token measurements, step projections, and attributed user-message wrappers. |
| **P1 · Core Domains** | [`src/permissions/`](src/permissions/), [`src/knowledge/`](src/knowledge/), [`src/tools/`](src/tools/) | Sandbox/approval modes & grants, knowledge safety/skills/memory contracts, tool error kinds/presentation/output/edit-arguments/MCP/Code Mode/traces. |
| **P0 · Leaves** | [`src/primitives/`](src/primitives/), [`src/reasoning/`](src/reasoning/) | JSON types, text truncation, Myers line diff, `IpcResult`, shared ID schemas, and reasoning effort selection/overrides. |

Single-package internals stay with their owning package rather than `@mico/protocol` (for example, tool capability matrices in [`@mico/coding-agent`](../coding-agent/src/ports/tool-capabilities.ts), verification command patterns in [`verification-patterns.ts`](../coding-agent/src/governance/security/verification-patterns.ts), and taint flags in [`taint-policy.ts`](../coding-agent/src/governance/information-flow/taint-policy.ts)).

## Find a contract

[`TurnStartRequest.source`](src/conversation/turn.ts) selects the input. Omit it for a new message. A queued input pairs `{ kind: 'queued', itemId }` with `queuedTurnRequestId(itemId)`. A retry uses a fresh request ID and `{ kind: 'retry', runId }` targeting the last failed or interrupted run. The [validator](src/conversation/turn.schema.ts) rejects old retry flags and mismatched queue keys.

| Change | Pure entry (`@mico/protocol`) | Runtime validator (`@mico/protocol/schemas`) |
| --- | --- | --- |
| Primitives, `IpcResult`, text helpers, line diff, and shared IDs | [`primitives/`](src/primitives/) (`json.ts`, `text.ts`, `line-diff.ts`, `ipc-result.ts`) | [ID schemas](src/primitives/ids.schema.ts) |
| Reasoning levels, capabilities, and effort selection | [Reasoning](src/reasoning/reasoning.ts) | [Reasoning schemas](src/reasoning/reasoning.schema.ts) |
| Sandbox and approval modes, grants, and scoped decisions | [Permissions](src/permissions/permissions.ts) | [Permission schemas](src/permissions/permissions.schema.ts) |
| Knowledge safety rules, skills, and memory records/inputs | [Safety](src/knowledge/safety.ts), [Skills](src/knowledge/skills.ts), [Memory](src/knowledge/memory.ts) | [Skill schemas](src/knowledge/skills.schema.ts), [Memory schemas](src/knowledge/memory.schema.ts) |
| Tool error kinds, presentation, live output, edit args, MCP, and traces | [Tools](src/tools/) (`error-kind.ts`, `presentation.ts`, `output.ts`, `edit-arguments.ts`, `mcp.ts`, `trace.ts`) | [Edit args](src/tools/edit-arguments.schema.ts), [MCP](src/tools/mcp.schema.ts), [Traces](src/tools/trace.schema.ts), [Turn stream](src/conversation/turn.schema.ts) |
| `RunCode` loadouts, epochs, and nested tool calls | [Code Mode](src/tools/code-mode.ts) | [Code Mode schemas](src/tools/code-mode.schema.ts) |
| Worker records, role profiles, assignments, events, and worktree state | [Records](src/subagents/records.ts), [Profiles](src/subagents/profiles.ts), [Tools](src/subagents/tools.ts) | [Subagent schemas](src/subagents/subagent.schema.ts) |
| Context budgets, measurements, step projections, and attribution | [Budget](src/context/budget.ts), [Measurement](src/context/measurement.ts), [Projection](src/context/projection.ts), [Attribution](src/context/attributed-context.ts) | [Measurement](src/context/measurement.schema.ts), [Projection](src/context/projection.schema.ts) |
| Task handoff progress and execution task graph DAG | [Task progress](src/planning/task-progress.ts), [Task graph](src/planning/task-graph.ts), [Graph engine](src/planning/task-graph-engine.ts) | [Task progress](src/planning/task-progress.schema.ts), [Task graph](src/planning/task-graph.schema.ts) |
| Provider streams, chat messages, turns, steering, and sessions | [Provider stream](src/conversation/provider-stream.ts), [Chat](src/conversation/chat.ts), [Turn](src/conversation/turn.ts), [Session](src/conversation/session.ts) | [Chat](src/conversation/chat.schema.ts), [Turn](src/conversation/turn.schema.ts), [Session](src/conversation/session.schema.ts) |

Keep [pure agent defaults](src/config/agent-defaults.ts) aligned with the [desktop settings parser](../../src/shared/ipc/schemas/agent-settings.ts). Preserve `sandboxMode` and `approvalMode` independently. Projecting them to the legacy `permissionMode` loses information.

## Change a contract

1. Define the shared pure types, constants, and Zod-free helpers inside the owning domain folder under [`src/`](src/) at the lowest tier (`P0`–`P3`) that preserves the acyclic DAG. Inside this package, import lower or sibling files directly—never import [`src/index.ts`](src/index.ts) or [`src/schemas.ts`](src/schemas.ts).
2. If a boundary reads untrusted data, colocate a `*.schema.ts` file next to the pure module, enforce compile-time parity with `satisfies z.ZodType<T>`, and export the schema from [`src/schemas.ts`](src/schemas.ts) while exporting pure types and constants from [`src/index.ts`](src/index.ts). [Turn types](src/conversation/turn.ts) and [turn schemas](src/conversation/turn.schema.ts) illustrate this split.
3. Follow the consumer. In-process sessions call `CodingAgent` directly. Desktop uses named channels from [the IPC manifest](../../src/shared/IpcChannel.ts) and validates each operation through [desktop contracts](../../src/shared/ipc/contracts.ts), including [worker controls](../../src/shared/ipc/schemas/agents.ts). See [the desktop call path](../../docs/architecture/desktop-host.md#typed-ipc-boundary-and-sender-teardown).
4. Exercise [type alignment and payload validation](src/__tests__/protocol-boundary.schema.test.ts) with `pnpm --filter @mico/protocol typecheck` and `pnpm --filter @mico/protocol test`. For import restrictions see [design and ownership](../../docs/design.md).

Keep runtime code independent of platform APIs, Node built-ins, React, and product services. **Both entries forbid `ai` and `@ai-sdk/*` imports** (including type-only imports). Root modules have zero external production imports; only colocated `*.schema.ts` files and [`src/schemas.ts`](src/schemas.ts) may import `zod`.
