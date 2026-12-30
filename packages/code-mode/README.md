# @mico/code-mode

[简体中文](README.zh-CN.md) · [RunCode architecture](../../docs/architecture/tools-skills-mcp.md#runcode) · [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.md) · [Formal verification](../../docs/architecture/evaluation-and-verification.md#formal-verification-tla)

Standalone bottom-layer QuickJS-WASM sandbox, worker pool, stateless-per-epoch approval replay engine, bounded JSON Schema-to-TypeScript compiler, and typed SDK generator. It sits strictly below `@mico/coding-agent` and depends only on `@mico/protocol`, `@mico/ai-providers`, `quickjs-emscripten`, and `zod` — with zero `@mico/coding-agent`, `@mico/agent-core`, or Electron imports (see [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.md)).

## Entry points

| Entry | Contents | Consumers |
| --- | --- | --- |
| [`@mico/code-mode`](src/index.ts) | Sandbox executors, warm worker pool, approval replay engine, SDK generator, catalog cache, TypeScript stripper, bounded schema-to-TS converter, pausable budget timer, and leaf descriptor/store ports | `@mico/coding-agent`, host runtimes, and standalone sandbox callers |
| [`@mico/code-mode/worker`](src/sandbox/worker-entry.ts) | Off-main-thread QuickJS-WASM `worker_threads` entrypoint (supports single-run and pooled leases) | `WorkerQuickJsCodeExecutor`, `QuickJsWarmWorkerPool`, and Electron's bundled `code-mode-worker` entrypoint |

## Key modules

| Module | Ownership |
| --- | --- |
| [`src/sandbox/worker-pool.ts`](src/sandbox/worker-pool.ts) / [`src/sandbox/worker-host.ts`](src/sandbox/worker-host.ts) / [`src/sandbox/executor.ts`](src/sandbox/executor.ts) | Isolated QuickJS-WASM execution in worker threads (pooled or single-run) or in-process with `SharedArrayBuffer` atomic interrupts and bounded memory, stack, RPC, console, and wall-clock limits. |
| [`src/sandbox/replay-runner.ts`](src/sandbox/replay-runner.ts) / [`src/sandbox/replay-log.ts`](src/sandbox/replay-log.ts) | Stateless-per-epoch approval pause, append-only `cm_log` replay with `deliverySeq` reply ordering, monotonic IFC taint latching, and atomic `CodeModeStorePort` commits on success only. |
| [`src/sandbox/sdk-generator.ts`](src/sandbox/sdk-generator.ts) / [`src/sandbox/sdk-catalog-cache.ts`](src/sandbox/sdk-catalog-cache.ts) / [`src/sandbox/ts-stripper.ts`](src/sandbox/ts-stripper.ts) | 1:1 `.d.ts` declaration and worker manifest generation from [`CodeModeToolDescriptor`](src/ports/descriptor.ts), LRU catalog caching, search-document projection, and line-preserving TypeScript stripping. |
| [`src/schema/schema-to-ts.ts`](src/schema/schema-to-ts.ts) | Bounded JSON Schema-to-TypeScript type renderer (depth, node, `$ref` fan-out, and byte caps) and memoized `toToolOutputJsonSchema`. |
| [`src/timing/pausable-clock.ts`](src/timing/pausable-clock.ts) | Shared pausable wall-clock budget timer that suspends during host RPCs and approval waits. |
| [`src/ports/`](src/ports/index.ts) | Leaf contracts ([`descriptor.ts`](src/ports/descriptor.ts), [`store.ts`](src/ports/store.ts)) kept independent of `src/sandbox/`. |

## Boundaries and invariants

- **Strip-only worker closure.** [`worker-entry.ts`](src/sandbox/worker-entry.ts) and every module it transitively imports execute under Node `worker_threads` strip-only TypeScript mode without build-time emit; avoid TypeScript constructor parameter properties, `enum`, and `namespace` in that closure.
- **Per-run realm isolation.** Every execution allocates a fresh `QuickJSRuntime` and `QuickJSContext` with prototype lockdown, deterministic prelude (`seed`, `baseEpochMs`), and a zeroed `SharedArrayBuffer` control latch. Workers recycle only on verified clean realm teardown and hard-terminate on timeouts, memory-limit breaches, aborts, or fatal console ceilings.
- **Formal TLA+ models.** [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) verifies stateless-per-epoch replay, modified-input approval, monotonic taint propagation, and no dirty store writes on pause or denial. [`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla) verifies causal `deliverySeq` reply ordering across concurrent RPC calls during replay.

## Verification

Run `pnpm --filter @mico/code-mode test`, `pnpm --filter @mico/code-mode typecheck`, and `pnpm run verify:tla` (checks [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) and [`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla)).
