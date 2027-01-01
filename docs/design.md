# Design Principles

[简体中文](design.zh-CN.md)

Start here when changing an import, a process boundary or a public interface. For subsystem behavior, follow the [architecture hub](architecture/README.md).

## Architecture and Ownership

| Change | Start here | Keep this responsibility with the owner |
| --- | --- | --- |
| Desktop startup and native capabilities | [Main](../src/main/main.ts) | Compose [desktop services](../src/main/desktop/), [AI domains](../src/main/ai/README.md), storage, IPC and shutdown. Inject paths into [data](../src/main/data/) to keep storage Electron-free. |
| Desktop operation | [Manifest](../src/shared/IpcChannel.ts) and [contracts](../src/shared/ipc/contracts.ts) | Declare the named API and its schemas. [Main handlers](../src/main/ipc/handlers/) receive validated input and the calling window. |
| Execution modes and worker controls | [Protocol shapes](../packages/protocol/src/types/), [desktop policy](../src/main/ai/session/agent-policy.ts) and [session host](../src/main/ai/session/session-host.ts) | Share pure defaults and wire types. Main resolves effective policy, checks run ownership and manages approvals. |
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

- **Protocol.** The two protocol entries belong to one package. The root can only use its own pure modules in production, and workspace packages below Electron (`protocol`, `ai-providers`, `agent-core`, `code-mode`, `coding-agent`, `eval`) forbid `ai` and `@ai-sdk/*` imports. Preload and renderer production code cannot directly import `zod` or `@mico/protocol/schemas`. Use type-only imports for shared schema types and prefer pure modules for runtime constants.
- **Desktop.** Electron belongs to main and preload. Keep `src/main/data/` free of Electron. Desktop services may import the IPC event emitter. Inject callbacks or wire handlers at the composition root for other IPC needs. Coordinate quit through main, lifecycle or tray. Non-session desktop adapters (`src/main/ai/{workspace,memory,mcp}`, `src/main/desktop`, `src/main/ipc/handlers`) cannot import `@mico/code-mode` or the root `@mico/coding-agent` runtime; they consume only leaf sub-exports (`@mico/coding-agent/knowledge`, `@mico/coding-agent/sandbox`) or `@mico/protocol`.
- **Renderer.** Only `api/` reads `window.api` in production. Keep `api/`, `stores/` and `lib/` independent of components and `App`. Keep `lib/` independent of stores, hooks, services and IPC. Access chat through `@renderer/hooks/chat`. It owns `@ai-sdk/react`, with an exception for transport tests.
- **Portability and internal package layers.** Keep Node built-ins out of shared, renderer, UI, protocol and core/provider runtime code. Keep React out of shared. Use `@mico/ai-providers/testing` for faux providers. Evaluation code consumes production packages in one direction. `@mico/code-mode` stays strictly below `@mico/coding-agent` (zero `@mico/coding-agent` or `@mico/agent-core` imports), and `@mico/coding-agent` enforces one-way internal layers (strict leaves `ports/`, `governance/ports/`, `search/`, `security/`, `workspace/outline/`; Level-1 knowledge slices `skills/` and `memory/`—with `memory/` importing only `search/`, `security/`, and `workspace/outline/`—beneath `workspace/`, `prompt/`, `governance/`, `models/`, `presentation/`, `context/`, `session/`, `tools/`, `extensions/`, `agents/`, `runtime/`, and `presets/`) plus barrel self-import guards across packages.

## Main AI Modules

Within `src/main/ai/`, only `session` composes the other domains. Cross-module consumers use the public barrels `@main/ai/{session,models,workspace,memory,mcp}`. See the [module map](../src/main/ai/README.md) for the entry points and [desktop host](architecture/desktop-host.md) for lifecycle and IPC.

Non-session desktop adapters (`src/main/ai/{workspace,memory,mcp}`, `src/main/desktop`, and `src/main/ipc/handlers`) stay independent of the assembled runtime by importing only the leaf sub-exports [`@mico/coding-agent/knowledge`](../packages/coding-agent/src/knowledge.ts) and [`@mico/coding-agent/sandbox`](../packages/coding-agent/src/sandbox.ts), alongside `@mico/protocol` (and `@mico/ai-providers` types where needed). Session composition in `src/main/ai/session/` wires `@mico/coding-agent`, and `src/main/ai/models/` imports its model selection contract from `@mico/coding-agent`. Within the packages, [execution primitives](../packages/agent-core/src/execution/), [Code Mode ports](../packages/code-mode/src/ports/), and [coding-agent leaf ports](../packages/coding-agent/src/ports/) stay independent of the upper layers that consume them.

## Review an Interface

- Compare the callers affected by an internal refactor with those affected by a business change. If implementation details force callers to change, narrow the interface or reconsider which module owns the behavior.
- Check whether consumers coordinate several flags to express one operation. Move a caller-specific choice to the caller, or split the interface when consumers need different contracts.
- Review irreversible choices first, especially durable schemas and public contracts. Encode repeatable rules in the compiler, lint or focused tests. Keep one request and cancellation path per operation.

Apply [repository verification](agent-guide.md#verification) before handoff.
