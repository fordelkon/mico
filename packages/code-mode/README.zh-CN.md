# @mico/code-mode

[English](README.md) · [RunCode 架构](../../docs/architecture/tools-skills-mcp.zh-CN.md#runcode) · [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.zh-CN.md) · [形式化验证](../../docs/architecture/evaluation-and-verification.zh-CN.md#形式化验证tla)

独立的底层 QuickJS-WASM 沙箱、工作线程池、按纪元无状态审批重放引擎、有界 JSON Schema 到 TypeScript 类型编译器与强类型 SDK 生成器。它位于 `@mico/coding-agent` 之下，仅依赖 `@mico/protocol`、`@mico/ai-providers`、`quickjs-emscripten` 与 `zod`——零 `@mico/coding-agent`、零 `@mico/agent-core`、零 Electron 导入（参见 [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.zh-CN.md)）。

## 公共入口

| 入口 | 内容 | 使用方 |
| --- | --- | --- |
| [`@mico/code-mode`](src/index.ts) | 热工作线程池、审批重放引擎、SDK 生成器、目录缓存、TypeScript 类型剥离器、可暂停预算计时器以及叶子描述符/存储端口 | `@mico/coding-agent`、宿主运行时与独立沙箱调用方 |
| [`@mico/code-mode/worker`](src/worker/entry.ts) | 脱离主线程的 QuickJS-WASM `worker_threads` 入口（统一池化租约协议） | `QuickJsWarmWorkerPool`、[`worker/host.ts`](src/worker/host.ts) 与 Electron 打包的 `code-mode-worker` 入口 |

## 核心模块

| 模块 | 职责 |
| --- | --- |
| [`src/worker/pool.ts`](src/worker/pool.ts) / [`src/worker/host.ts`](src/worker/host.ts) / [`src/worker/entry.ts`](src/worker/entry.ts) / [`src/worker/protocol.ts`](src/worker/protocol.ts) | 主线程热工作线程池与租约宿主（不加载 QuickJS 与 SDK 代码生成），配合仅剥离类型的 `worker_threads` 入口和 4 字节 `SharedArrayBuffer` 原子中断协议。 |
| [`src/runtime/realm-runner.ts`](src/runtime/realm-runner.ts) / [`src/runtime/sdk-bindings.ts`](src/runtime/sdk-bindings.ts) / [`src/runtime/quickjs.ts`](src/runtime/quickjs.ts) / [`src/runtime/marshal.ts`](src/runtime/marshal.ts) | `quickjs-emscripten` 的唯一持有者：单次运行隔离的 QuickJS 域执行引擎、原型锁定、确定性前导环境、值编组与清单驱动的命名空间 Proxy 绑定。 |
| [`src/replay/runner.ts`](src/replay/runner.ts) / [`src/replay/log.ts`](src/replay/log.ts) / [`src/replay/store-transaction.ts`](src/replay/store-transaction.ts) | 与执行器解耦、零 QuickJS 依赖的按纪元无状态审批暂停、带 `deliverySeq` 回复排序的只追加 `cm_log` 重放、单调 IFC 污点锁存，以及仅在成功完成时原子提交 `CodeModeStorePort`。 |
| [`src/sdk/render.ts`](src/sdk/render.ts) / [`src/sdk/catalog-cache.ts`](src/sdk/catalog-cache.ts) / [`src/sdk/descriptors.ts`](src/sdk/descriptors.ts) / [`src/sdk/builtins.ts`](src/sdk/builtins.ts) / [`src/sdk/identifiers.ts`](src/sdk/identifiers.ts) / [`src/sdk/ts-stripper.ts`](src/sdk/ts-stripper.ts) | 基于 [`CodeModeToolDescriptor`](src/ports/descriptor.ts) 的 1:1 `.d.ts` 声明与清单生成、标识符规范化、LRU 目录缓存以及零 Zod 依赖的保持行号对齐 TypeScript 类型剥离。 |
| [`src/contracts/`](src/contracts/limits.ts) | 纯 T0 仅剥离类型基础层：统一 RPC 契约（[`rpc.ts`](src/contracts/rpc.ts)）、限额与运行时指纹（[`limits.ts`](src/contracts/limits.ts)、[`preludes.ts`](src/contracts/preludes.ts)）、预校验工作线程清单投影（[`manifest.ts`](src/contracts/manifest.ts)）、错误类型（[`errors.ts`](src/contracts/errors.ts)）与控制台/唤醒控制（[`controls.ts`](src/contracts/controls.ts)）。 |
| [`src/schema/schema-to-ts.ts`](src/schema/schema-to-ts.ts) | 纯粹、零 Zod 依赖的有界 JSON Schema 到 TypeScript 类型渲染器（深度、节点数、`$ref` 展开数与字节预算限制）。 |
| [`src/timing/pausable-clock.ts`](src/timing/pausable-clock.ts) | 共享的可暂停挂钟预算计时器，在宿主 RPC 与审批等待期间自动暂停计费。 |
| [`src/ports/`](src/ports/descriptor.ts) | 独立于上层领域的纯叶子契约（[`descriptor.ts`](src/ports/descriptor.ts)、[`store.ts`](src/ports/store.ts)）。 |

## 边界与不变量

- **仅剥离类型的工作线程闭包。** [`worker/entry.ts`](src/worker/entry.ts) 及其传递导入的所有模块（`worker/protocol.ts`、`runtime/*`、`contracts/*`）都在 Node `worker_threads` 仅剥离类型（strip-only）模式下直接执行，因此该闭包内不得使用 TypeScript 构造函数参数属性、`enum` 或 `namespace`。
- **严格领域隔离。** `scripts/lint/architecture.mjs` 强制约束 `ports/`、`schema/`、`timing/` 与 `contracts/` 保持纯叶子、`schema/` 零 Zod 依赖、仅 `runtime/` 允许导入 `quickjs-emscripten`，且主线程 `worker/{host,pool}.ts`、`sdk/` 与 `replay/` 彼此解耦且不加载 QuickJS。
- **单次运行域隔离。** 每次执行均分配全新的 `QuickJSRuntime` 与 `QuickJSContext`，启用原型锁定、确定性前导环境（`seed`、`baseEpochMs`）和清零的 `SharedArrayBuffer` 控制标志；仅在验证域已干净销毁后才回收工作线程，超时、内存超限、中止或致命控制台上限均立即硬终止。
- **TLA+ 形式化模型。** [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) 验证无状态纪元重放、修改参数后的审批、单调污点传播以及暂停/拒绝时绝不产生脏存储写入；[`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla) 验证并发 RPC 重放时的 `deliverySeq` 因果回复顺序。

## 验证

运行 `pnpm --filter @mico/code-mode test`、`pnpm --filter @mico/code-mode typecheck` 与 `pnpm run verify:tla`（检查 [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) 与 [`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla)）。
