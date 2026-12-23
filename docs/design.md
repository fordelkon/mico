# Design Principles

Use these rules when changing or reviewing module boundaries. Tests verify today's behavior; they cannot answer whether a change made the next change harder. Watch cross-module coupling: how much detail a change must know about other modules, and how many conventions it must maintain. This document owns process boundaries, import rules, and review criteria, and routes to canonical subsystem guides.

## Architecture and Ownership

Main owns native resources and persistence. Renderer calls desktop operations through `window.api`. Preload builds this bridge in the renderer's isolated context.

| Entry point | Responsibility |
| --- | --- |
| [Main](../src/main/main.ts) | Initialize [desktop services](../src/main/desktop/), [AI modules](../src/main/ai/README.md), and SQLite/JSON storage; register [IPC](../src/main/ipc/register.ts); coordinate shutdown. |
| [Preload](../src/preload/index.ts) | Supply Electron IPC transport and platform to [`createDesktopApi`](../src/preload/desktop-api.ts). Expose `window.api` without Zod. |
| [Renderer](../src/renderer/main.tsx) | Mount React UI and browser state; access native capabilities only through `window.api`. |
| [Shared contracts](../src/shared/ipc/contracts.ts) | Define `DesktopApi` and pair [`ipcManifest`](../src/shared/IpcChannel.ts) channels with request, response, and event schemas. Free of browser, Node, and Electron APIs. |

Four workspace packages separate reusable UI and agent execution from the desktop host (Node.js >= 26):

- [`packages/ui/`](../packages/ui/README.md): reusable UI primitives and composites; product compositions stay in renderer.
- [`packages/coding-agent/`](../packages/coding-agent/README.md): coding sessions, tools, skills, prompts, context, compaction, and harnesses; `@mico/coding-agent/contracts` exports environment-neutral schemas.
- [`packages/agent-core/`](../packages/agent-core/README.md): policy-free model loop, controller, bounded text generation, retry policy, and telemetry.
- [`packages/ai-providers/`](../packages/ai-providers/README.md): zero-SDK adapters, protocol parsers, replay normalization, and request negotiation; configuration stays in main.

Fix limitations at the owning module rather than compensating in consumers.

### Imports and Infrastructure

- Use relative imports within a feature/domain; use `@main/*`, `@renderer/*`, and `@shared/*` only for stable cross-domain imports.
- Consume workspace packages via public entries (`@mico/*`, `@mico/coding-agent/contracts`, `@mico/coding-agent/eval`).
- Keep build, type-check, and lint config process-aware and separate from domain code; prefer `@electron-toolkit/*` and established libraries over custom infrastructure.

## Ask Whether the Interface Isolates Change

- When internals change, the outside interface should rarely move. Compare interface churn against implementation churn in git history.
- Business requirement changes justify interface changes; an internal refactor dragging callers along means volatile internals leaked. Narrow, re-abstract, or merge the modules.

## Enforce Boundaries with Mechanisms, Not Vigilance

- Conventions enforced only by memory are nominal; raise the share of violation sites guarded by compiler, lint, or tests.
- Allow one name, one request path, and one cancellation mechanism per concept; put non-automatable checks on human review.
- [`architecture/process-imports`](../scripts/lint/architecture.mjs) ([tests](../scripts/lint/architecture.test.mjs)) inspects static/dynamic imports, re-exports, and `require`, enforcing:
  - **9-owner matrix**: `main`, `preload`, `renderer`, `shared`, `ui`, `agent-core`, `coding-agent`, `contracts`, `ai-providers`.
  - **6 private module barrels**: `@renderer/hooks/chat` and `@main/ai/{session,models,workspace,memory,mcp}`; `@ai-sdk/react` is restricted to `src/renderer/hooks/chat` and transport tests.
  - **One-way `src/main/ai`**: only `session` may import `models`, `workspace`, `memory`, or `mcp` (via public barrels).
  - **24 internal package direction guards**: acyclic submodules, no internal barrel imports, durable runtime independent of headless harnesses, stores independent of orchestration.
  - **`@mico/coding-agent/contracts` isolation**: allows only internal files, `zod`, type-only `'ai'`, and `'vitest'` in tests; Electron APIs stay in `main`/`preload`; Node built-ins are barred from `renderer`, `shared`, `ui`, and core/provider runtime sources.
- Recurring code smells are blocked by [anti-slop rules](../tools/oxlint/anti-slop).

## Keep Shared Modules Free of Special Cases

- A parameter used by one or two callers is a question, not a verdict. The smell is each consumer needing its own flag combination.
- When callers must coordinate flags ("A needs X, B must disable Y"), move the special logic to the caller or split a narrower interface.

## Review What Is Expensive to Reverse

- Coupling metrics give hints; the real question is whether common changes keep getting costlier.
- Spend human review on hard-to-reverse seams—ownership boundaries, public contracts, and persistence schemas—not every line.

## Main AI Modules

Detailed subsystem contracts, data schemas, and runtime invariants live in canonical architecture guides (one home per fact, with `.zh-CN.md` mirrors) and ADRs:

| Subsystem | Canonical document |
| --- | --- |
| Overview & subsystem map | [Architecture Hub](architecture/README.md) |
| L0–L5 harness & seams | [Layered Harness](architecture/layered-harness.md) |
| Turn admission, loop, settlement | [Session Runtime](architecture/session-runtime.md) |
| 4 SQLite DBs, MVCC, CAS, recovery | [Storage and Durability](architecture/storage-and-durability.md) |
| Ring-1 prefix, folding, compaction, memory | [Context and Memory](architecture/context-and-memory.md) |
| Tools, sandboxing, skills, MCP | [Tools, Skills, and MCP](architecture/tools-skills-mcp.md) |
| Lifecycle, IPC, providers, chat, follow-ups, steering, diagnostics | [Desktop Host](architecture/desktop-host.md) |
| Zero-SDK adapters, replay, negotiation | [Provider Protocols](architecture/provider-protocols.md) |
| Tests, evals, 12 TLA+ models | [Evaluation and Verification](architecture/evaluation-and-verification.md) |
| Decisions (ADR-001 – ADR-009) | [ADR Index](adr/README.md) |

Apply [repository verification](agent-guide.md#verification) before handoff. Judge design changes by trend: shrinking external edits after internal refactors, conventions graduating into enforced checks, and shared interfaces staying free of business branches.
