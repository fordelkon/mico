# 设计原则

[English](design.md)

修改导入、进程边界或公共接口时从这里开始。各子系统的行为见[架构总览](architecture/README.zh-CN.md)。

## 架构与职责归属

| 改动 | 入口 | 模块职责 |
| --- | --- | --- |
| 桌面启动与原生能力 | [主进程](../src/main/main.ts) | 组合[桌面服务](../src/main/desktop/)、[AI 领域模块](../src/main/ai/README.zh-CN.md)、存储、[安全模块](../src/main/security/secret-vault.ts)、IPC 和退出流程。向[数据层](../src/main/data/)、安全模块与 AI 领域注入路径和原生回调，使其不依赖 Electron。 |
| 桌面操作 | [清单](../src/shared/IpcChannel.ts)与[契约](../src/shared/ipc/contracts.ts) | 声明具名 API 及其校验规则。[主进程处理器](../src/main/ipc/handlers/)接收已验证的输入和发起调用的窗口。 |
| 执行模式与子代理控制 | [协议契约](../packages/protocol/src/)、[桌面策略](../src/main/ai/session/host/agent-policy.ts)与[会话宿主](../src/main/ai/session/host/session-host.ts) | 共享纯默认值与传输类型。主进程解析生效的策略，检查运行归属并管理审批。 |
| 桥接 | [预加载](../src/preload/desktop-api.ts) | 通过 `window.api` 暴露具名方法，解包调用结果，复用事件订阅。保持 Electron 原始传输接口私有。 |
| 渲染端行为 | [API](../src/renderer/api/index.ts)、[状态仓库](../src/renderer/stores/index.ts)、[聊天](../src/renderer/hooks/chat/index.ts) | 通过 `@renderer/api` 访问当前桥接对象。共享状态放在视图之外，纯辅助函数放在 `lib/`，产品组件放在渲染端。 |

### 导入与基础设施

领域内部使用相对导入，跨领域使用 `@main/*`、`@renderer/*` 或 `@shared/*`。工作区包通过声明的公共导出使用。下表列出[导入规则](../scripts/lint/architecture.mjs)允许的跨模块依赖。每个包仍需声明实际使用的依赖。

| 来源 | 允许导入的其他模块 |
| --- | --- |
| 主进程 | shared, protocol, protocol/schemas, ai-providers, agent-core, code-mode, coding-agent |
| 预加载 | shared, protocol |
| 渲染端 | shared, protocol, ui |
| 共享层 | protocol, protocol/schemas |
| [@mico/protocol](../packages/protocol/README.zh-CN.md) | 无 |
| @mico/protocol/schemas | protocol |
| [@mico/ui](../packages/ui/README.zh-CN.md) | 无 |
| [@mico/ai-providers](../packages/ai-providers/README.zh-CN.md) | protocol |
| [@mico/agent-core](../packages/agent-core/README.zh-CN.md) | protocol, ai-providers |
| [@mico/code-mode](../packages/code-mode/README.zh-CN.md) | protocol, protocol/schemas, ai-providers |
| [@mico/coding-agent](../packages/coding-agent/README.zh-CN.md) | protocol, protocol/schemas, ai-providers, agent-core, code-mode |
| [@mico/eval](../packages/eval/README.zh-CN.md) | protocol, protocol/schemas, ai-providers, agent-core, code-mode, coding-agent |

## 用机制约束边界

[`architecture/process-imports`](../scripts/lint/architecture.mjs) 及其[测试](../scripts/lint/architecture.test.mjs)覆盖字面量导入、再导出、动态导入和 `require`。新增入口时注意以下边界。

- **协议。** 两个协议入口属于同一个包（`src/index.ts` 提供纯类型、常量与辅助函数，`src/schemas.ts` 仅导出就近放置的 `*.schema.ts` Zod 校验器，包内按领域优先五层无环 DAG 组织）。根入口在生产代码中只能使用包内纯模块，Electron 之下的工作区包（`protocol`、`ai-providers`、`agent-core`、`code-mode`、`coding-agent`、`eval`）均禁止导入 `ai` 与 `@ai-sdk/*`。预加载和渲染端的生产代码禁止直接导入 `zod` 或 `@mico/protocol/schemas`。纯类型与运行时常量统一从 `@mico/protocol` 导入，仅在校验边界导入 `@mico/protocol/schemas`。
- **桌面端。** Electron 仅用于预加载、`src/main/main.ts`、`src/main/ipc/` 与 `src/main/desktop/window/`。`src/main/data/`（仅限纯 Node 与 `@mico/protocol`）、`src/main/security/`（无 Electron 依赖，叶子[契约](../src/main/security/contracts.ts)供 `src/main/ai/` 消费）、`src/main/ai/` 以及非窗口类的 `src/main/desktop/` 模块均不依赖 Electron，由 `src/main/main.ts` 注入路径和回调。`src/main/desktop/` 完全独立于 `src/main/ipc/` 和 `src/main/ai/`，IPC 推送和跨领域回调统一在组合入口接线。`src/main/ipc/` 内保持单向依赖（`register.ts` → `handlers/` → `transport/`）。通过主入口、[窗口关闭](../src/main/desktop/window/closing.ts)或[托盘](../src/main/desktop/window/tray.ts)协调退出。非会话桌面适配器（`src/main/ai/{workspace,memory,mcp}`、`src/main/desktop`、`src/main/ipc/handlers`）禁止导入 `@mico/code-mode` 或根入口 `@mico/coding-agent` 运行时，仅可消费叶子子导出（`@mico/coding-agent/knowledge`、`@mico/coding-agent/sandbox`）或 `@mico/protocol`。
- **渲染端。** 生产代码中仅 `api/` 读取 `window.api`。`api/`、`stores/`、`lib/` 不依赖组件或 `App`。`lib/` 不依赖状态仓库、钩子、服务或 IPC。通过 `@renderer/hooks/chat` 访问聊天。除传输层测试外，只有该模块可使用 `@ai-sdk/react`。
- **可移植性与包内分层。** 共享层、渲染端、UI、协议及核心与 Provider 运行时代码不使用 Node 内置模块。共享层不依赖 React。测试用模拟 Provider 从 `@mico/ai-providers/testing` 导入。评测代码单向依赖生产包。`@mico/code-mode` 独立于 `@mico/coding-agent` 和 `@mico/agent-core`。[编程代理的包内分层](../packages/coding-agent/README.zh-CN.md#内部有向分层架构)让共享契约与知识模块独立于执行层。[无头会话工厂](../packages/coding-agent/src/create-agent-session.ts)负责装配运行时。包内模块不能导入自身的包入口。

## 主进程 AI 模块

在 `src/main/ai/` 内，仅 `session` 组合其他领域模块。跨模块调用者使用 `@main/ai/{session,models,workspace,memory,mcp}` 公共入口。各入口见[模块地图](../src/main/ai/README.zh-CN.md)，生命周期与 IPC 见[桌面宿主](architecture/desktop-host.zh-CN.md)。

非会话桌面适配器（`src/main/ai/{workspace,memory,mcp}`、`src/main/desktop` 与 `src/main/ipc/handlers`）通过只引入叶子子导出 [`@mico/coding-agent/knowledge`](../packages/coding-agent/src/knowledge.ts)、[`@mico/coding-agent/sandbox`](../packages/coding-agent/src/sandbox.ts) 以及 `@mico/protocol`（按需使用 `@mico/ai-providers` 类型）与完整运行时保持解耦。会话组合在 `src/main/ai/session/` 中装配 `@mico/coding-agent`，`src/main/ai/models/` 从 `@mico/coding-agent` 引入模型选择契约。包内的 [agent-core 契约](../packages/agent-core/src/contracts/)（以及 `timing/`、`usage/`、`retry/`、`telemetry/` 与 `guards/`）、[Code Mode 端口](../packages/code-mode/src/ports/)与[coding-agent 叶子端口](../packages/coding-agent/src/ports/)均保持独立，避免反向依赖上层调用方。

## 评审接口

- 比较内部重构和业务变更分别影响哪些调用者。若实现细节迫使调用者修改，考虑缩小接口或重新确定行为归属。
- 检查调用方是否要组合多个开关才能表达一个操作。将特定选择交还给调用方，或在不同消费者需要不同契约时拆分接口。
- 优先评审难以逆转的决定，尤其是持久化结构与公共契约。将重复规则纳入编译器、静态检查或有针对性的测试。每种操作保留一条请求路径和一条取消路径。

交付前执行[仓库验证](agent-guide.zh-CN.md#验证)。
