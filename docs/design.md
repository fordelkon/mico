# Design Principles

[简体中文](design.zh-CN.md)

Start here when changing an import, a process boundary or a public interface. For subsystem behavior, follow the [architecture hub](architecture/README.md).

## Architecture and Ownership

| Change | Start here | Keep this responsibility with the owner |
| --- | --- | --- |
| Desktop startup and native capabilities | [Main](../src/main/main.ts) | Compose [desktop services](../src/main/desktop/), [AI domains](../src/main/ai/README.md), storage, [security](../src/main/security/secret-vault.ts), IPC and shutdown. Inject paths and native callbacks into [data](../src/main/data/), security and AI domains to keep them Electron-free. |
| Desktop operation | [Manifest](../src/shared/IpcChannel.ts) and [contracts](../src/shared/ipc/contracts.ts) | Declare the named API and its schemas. [Main handlers](../src/main/ipc/handlers/) receive validated input and the calling window. |
| Execution modes and worker controls | [Protocol contracts](../packages/protocol/src/), [desktop policy](../src/main/ai/session/host/agent-policy.ts) and [session host](../src/main/ai/session/host/session-host.ts) | Share pure defaults and wire types. Main resolves effective policy, checks run ownership and manages approvals. |
| Bridge | [Preload](../src/preload/desktop-api.ts) | Expose named methods on `window.api`, unwrap invoke results and multiplex subscriptions. Keep raw Electron transport private. |
| Renderer behavior | [API](../src/renderer/api/index.ts), [stores](../src/renderer/stores/index.ts), [chat](../src/renderer/hooks/chat/index.ts) | Reach the live bridge through `@renderer/api`. Keep shared state outside views, pure helpers in `lib/` and product components in the renderer. |

### Imports and Infrastructure

Use relative imports within a domain and `@main/*`, `@renderer/*` or `@shared/*` across domains. Consume workspace packages through declared public exports. The table lists the other owners a module **may** import under [the lint policy](../scripts/lint/architecture.mjs). Each package still needs to declare the dependencies it uses.

| Source | Allowed cross-owner imports |
| --- | --- |
| Main | shared, protocol, protocol/schemas, ai-providers, agent-core, code-mode, coding-agent |
| Preload | shared, protocol |
| Renderer | shared, protocol, ui |
| Shared | protocol, protocol/schemas |
| [@mico/protocol](../packages/protocol/README.md) | None |
| @mico/protocol/schemas | protocol |
| [@mico/ui](../packages/ui/README.md) | None |
| [@mico/ai-providers](../packages/ai-providers/README.md) | protocol |
| [@mico/agent-core](../packages/agent-core/README.md) | protocol, ai-providers |
| [@mico/code-mode](../packages/code-mode/README.md) | protocol, protocol/schemas, ai-providers |
| [@mico/coding-agent](../packages/coding-agent/README.md) | protocol, protocol/schemas, ai-providers, agent-core, code-mode |
| [@mico/eval](../packages/eval/README.md) | protocol, protocol/schemas, ai-providers, agent-core, code-mode, coding-agent |

## Enforce Boundaries with Mechanisms, Not Vigilance

[`architecture/process-imports`](../scripts/lint/architecture.mjs) and its [tests](../scripts/lint/architecture.test.mjs) cover literal imports, re-exports, dynamic imports and `require`. Keep these boundaries visible when adding an entry point.

- **Protocol.** The two protocol entries belong to one package (`src/index.ts` for pure types/constants/helpers and `src/schemas.ts` strictly for colocated `*.schema.ts` Zod validators, organized in a 5-tier domain-first acyclic DAG). The root can only use its own pure modules in production, and workspace packages below Electron (`protocol`, `ai-providers`, `agent-core`, `code-mode`, `coding-agent`, `eval`) forbid `ai` and `@ai-sdk/*` imports. Preload and renderer production code cannot directly import `zod` or `@mico/protocol/schemas`. Use `@mico/protocol` for pure types and runtime constants, and `@mico/protocol/schemas` only at validation boundaries.
- **Desktop.** Electron belongs to preload, `src/main/main.ts`, `src/main/ipc/`, and `src/main/desktop/window/`. Keep `src/main/data/` (pure Node and `@mico/protocol` only), `src/main/security/` (Electron-free, with leaf [contracts](../src/main/security/contracts.ts) consumed by `src/main/ai/`), `src/main/ai/`, and non-window `src/main/desktop/` modules free of Electron by injecting paths and callbacks from `src/main/main.ts`. Keep `src/main/desktop/` independent of `src/main/ipc/` and `src/main/ai/`; wire IPC pushes and cross-domain callbacks at the composition root. Inside `src/main/ipc/`, keep direction strict (`register.ts` → `handlers/` → `transport/`). Coordinate quit through main, [window closing](../src/main/desktop/window/closing.ts) or [tray](../src/main/desktop/window/tray.ts). Non-session desktop adapters (`src/main/ai/{workspace,memory,mcp}`, `src/main/desktop`, `src/main/ipc/handlers`) cannot import `@mico/code-mode` or the root `@mico/coding-agent` runtime; they consume only leaf sub-exports (`@mico/coding-agent/knowledge`, `@mico/coding-agent/sandbox`) or `@mico/protocol`.
- **Renderer.** Only `api/` reads `window.api` in production. Keep `api/`, `stores/` and `lib/` independent of components and `App`. Keep `lib/` independent of stores, hooks, services and IPC. Access chat through `@renderer/hooks/chat`. It owns `@ai-sdk/react`, with an exception for transport tests.
- **Portability and internal package layers.** Keep Node built-ins out of shared, renderer, UI, protocol and core/provider runtime code. Keep React out of shared. Use `@mico/ai-providers/testing` for faux providers. Evaluation code consumes production packages in one direction. `@mico/code-mode` stays independent of `@mico/coding-agent` and `@mico/agent-core`. The [coding-agent layers](../packages/coding-agent/README.md#internal-layered-architecture) keep shared contracts and knowledge independent of execution. The [headless factory](../packages/coding-agent/src/create-agent-session.ts) composes the runtime. Internal modules cannot import their own package entry points.

## Main AI Modules

Within `src/main/ai/`, only `session` composes the other domains. Cross-module consumers use the public barrels `@main/ai/{session,models,workspace,memory,mcp}`. See the [module map](../src/main/ai/README.md) for the entry points and [desktop host](architecture/desktop-host.md) for lifecycle and IPC.

Non-session desktop adapters (`src/main/ai/{workspace,memory,mcp}`, `src/main/desktop`, and `src/main/ipc/handlers`) stay independent of the assembled runtime by importing only the leaf sub-exports [`@mico/coding-agent/knowledge`](../packages/coding-agent/src/knowledge.ts) and [`@mico/coding-agent/sandbox`](../packages/coding-agent/src/sandbox.ts), alongside `@mico/protocol` (and `@mico/ai-providers` types where needed). Session composition in `src/main/ai/session/` wires `@mico/coding-agent`, and `src/main/ai/models/` imports its model selection contract from `@mico/coding-agent`. Within the packages, [agent-core contracts](../packages/agent-core/src/contracts/) (alongside `timing/`, `usage/`, `retry/`, `telemetry/`, and `guards/`), [Code Mode ports](../packages/code-mode/src/ports/), and [coding-agent leaf ports](../packages/coding-agent/src/ports/) stay independent of the upper layers that consume them.

## Review an Interface

- Compare the callers affected by an internal refactor with those affected by a business change. If implementation details force callers to change, narrow the interface or reconsider which module owns the behavior.
- Check whether consumers coordinate several flags to express one operation. Move a caller-specific choice to the caller, or split the interface when consumers need different contracts.
- Review irreversible choices first, especially durable schemas and public contracts. Encode repeatable rules in the compiler, lint or focused tests. Keep one request and cancellation path per operation.

Apply [repository verification](agent-guide.md#verification) before handoff.
