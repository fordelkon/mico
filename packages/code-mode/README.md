# @mico/code-mode

[简体中文](README.zh-CN.md) · [RunCode architecture](../../docs/architecture/tools-skills-mcp.md#runcode) · [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.md) · [Formal verification](../../docs/architecture/evaluation-and-verification.md#formal-verification-tla)

Standalone bottom-layer QuickJS-WASM sandbox, worker pool, stateless-per-epoch approval replay engine, bounded JSON Schema-to-TypeScript compiler, and typed SDK generator. It sits strictly below `@mico/coding-agent` and depends only on `@mico/protocol`, `@mico/ai-providers`, `quickjs-emscripten`, and `zod` — with zero `@mico/coding-agent`, `@mico/agent-core`, or Electron imports (see [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.md)).

## Entry points

| Entry | Contents | Consumers |
| --- | --- | --- |
| [`@mico/code-mode`](src/index.ts) | Warm worker pool, approval replay engine, SDK generator, catalog cache, TypeScript stripper, pausable budget timer, and leaf descriptor/store ports | `@mico/coding-agent`, host runtimes, and standalone sandbox callers |
| [`@mico/code-mode/worker`](src/worker/entry.ts) | Off-main-thread QuickJS-WASM `worker_threads` entrypoint (pooled lease protocol) | `QuickJsWarmWorkerPool`, [`worker/host.ts`](src/worker/host.ts), and Electron's bundled `code-mode-worker` entrypoint |

## Key modules

| Module | Ownership |
| --- | --- |
| [`src/worker/pool.ts`](src/worker/pool.ts) / [`src/worker/host.ts`](src/worker/host.ts) / [`src/worker/entry.ts`](src/worker/entry.ts) / [`src/worker/protocol.ts`](src/worker/protocol.ts) | Main-thread warm worker pool and lease host (QuickJS-free, SDK-free) paired with the strip-only `worker_threads` entrypoint and 4-byte `SharedArrayBuffer` atomic interrupt protocol. |
| [`src/runtime/realm-runner.ts`](src/runtime/realm-runner.ts) / [`src/runtime/sdk-bindings.ts`](src/runtime/sdk-bindings.ts) / [`src/runtime/quickjs.ts`](src/runtime/quickjs.ts) / [`src/runtime/marshal.ts`](src/runtime/marshal.ts) | Sole owner of `quickjs-emscripten`: per-run isolated QuickJS realm engine, prototype lockdown, deterministic prelude, value marshaling, and manifest-driven namespace Proxy bindings. |
| [`src/replay/runner.ts`](src/replay/runner.ts) / [`src/replay/log.ts`](src/replay/log.ts) / [`src/replay/store-transaction.ts`](src/replay/store-transaction.ts) | Executor-agnostic, QuickJS-free stateless-per-epoch approval pause, append-only `cm_log` replay with `deliverySeq` reply ordering, monotonic IFC taint latching, and transactional `CodeModeStorePort` commits on success only. |
| [`src/sdk/render.ts`](src/sdk/render.ts) / [`src/sdk/catalog-cache.ts`](src/sdk/catalog-cache.ts) / [`src/sdk/descriptors.ts`](src/sdk/descriptors.ts) / [`src/sdk/builtins.ts`](src/sdk/builtins.ts) / [`src/sdk/identifiers.ts`](src/sdk/identifiers.ts) / [`src/sdk/ts-stripper.ts`](src/sdk/ts-stripper.ts) | 1:1 `.d.ts` declaration and manifest generation from [`CodeModeToolDescriptor`](src/ports/descriptor.ts), identifier normalization, LRU catalog caching, and Zod-free line-preserving TypeScript stripping. |
| [`src/contracts/`](src/contracts/limits.ts) | Pure strip-only T0 substrate: unified RPC contracts ([`rpc.ts`](src/contracts/rpc.ts)), limits & runtime fingerprinting ([`limits.ts`](src/contracts/limits.ts), [`preludes.ts`](src/contracts/preludes.ts)), pre-validated worker manifest projection ([`manifest.ts`](src/contracts/manifest.ts)), error classes ([`errors.ts`](src/contracts/errors.ts)), and console/wakeup controls ([`controls.ts`](src/contracts/controls.ts)). |
| [`src/schema/schema-to-ts.ts`](src/schema/schema-to-ts.ts) | Pure, Zod-free bounded JSON Schema-to-TypeScript type renderer (depth, node, `$ref` fan-out, and byte caps). |
| [`src/timing/pausable-clock.ts`](src/timing/pausable-clock.ts) | Shared pausable wall-clock budget timer that suspends during host RPCs and approval waits. |
| [`src/ports/`](src/ports/descriptor.ts) | Pure leaf contracts ([`descriptor.ts`](src/ports/descriptor.ts), [`store.ts`](src/ports/store.ts)) kept independent of upper domains. |

## Boundaries and invariants

- **Strip-only worker closure.** [`worker/entry.ts`](src/worker/entry.ts) and every module it transitively imports (`worker/protocol.ts`, `runtime/*`, `contracts/*`) execute under Node `worker_threads` strip-only TypeScript mode without build-time emit; avoid TypeScript constructor parameter properties, `enum`, and `namespace` in that closure.
- **Strict domain isolation.** `scripts/lint/architecture.mjs` enforces that `ports/`, `schema/`, `timing/`, and `contracts/` remain pure leaves, `schema/` stays Zod-free, only `runtime/` imports `quickjs-emscripten`, and main-thread `worker/{host,pool}.ts`, `sdk/`, and `replay/` stay decoupled from QuickJS and each other.
- **Per-run realm isolation.** Every execution allocates a fresh `QuickJSRuntime` and `QuickJSContext` with prototype lockdown, deterministic prelude (`seed`, `baseEpochMs`), and a zeroed `SharedArrayBuffer` control latch. Workers recycle only on verified clean realm teardown and hard-terminate on timeouts, memory-limit breaches, aborts, or fatal console ceilings.
- **Formal TLA+ models.** [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) verifies stateless-per-epoch replay, modified-input approval, monotonic taint propagation, and no dirty store writes on pause or denial. [`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla) verifies causal `deliverySeq` reply ordering across concurrent RPC calls during replay.

## Verification

Run `pnpm --filter @mico/code-mode test`, `pnpm --filter @mico/code-mode typecheck`, and `pnpm run verify:tla` (checks [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) and [`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla)).
