# @mico/protocol

[English](README.md)

桌面端、代理运行时、Provider 适配器和评测代码通过两个[公共入口](package.json)共享跨边界数据结构。根据调用方需求选择入口。

| 入口 | 内容 | 使用方 |
| --- | --- | --- |
| [`@mico/protocol`](src/index.ts) | 零 Zod 依赖的纯 TypeScript 类型、常量与无 Zod 辅助函数，按领域组织（[基础原语](src/primitives/)、[推理](src/reasoning/)、[权限](src/permissions/)、[知识](src/knowledge/)、[工具](src/tools/)、[子代理](src/subagents/)、[上下文](src/context/)、[规划](src/planning/)、[对话](src/conversation/)、[默认配置](src/config/)） | 全部层级，包括预加载、渲染端、浏览器和 Node。生产代码零外部依赖。 |
| [`@mico/protocol/schemas`](src/schemas.ts) | 仅包含就近放置的 `*.schema.ts` 运行时 Zod 校验规则与构造器。不再转导出纯根入口符号——类型、常量和纯辅助函数一律从 `@mico/protocol` 导入。 | 主进程、共享 IPC 契约、`@mico/code-mode`、`@mico/coding-agent` 与 `@mico/eval`。禁止在预加载和渲染端生产代码中导入。 |

## 领域优先五层无环结构

包内模块遵循由 [`architecture/process-imports`](../../scripts/lint/architecture.mjs) 强制执行的五层无环 DAG（`P4 → P3 → P2 → P1 → P0`）。运行时 Zod 校验器以 `*.schema.ts` 就近放在对应的纯契约模块旁。

| 层级 | 目录 / 文件 | 职责 |
| --- | --- | --- |
| **P4 · 公共入口** | [`src/index.ts`](src/index.ts)、[`src/schemas.ts`](src/schemas.ts)、[`src/__tests__/protocol-boundary.schema.test.ts`](src/__tests__/protocol-boundary.schema.test.ts) | 纯根入口、仅含 Schema 的校验入口，以及跨入口边界与类型一致性测试。 |
| **P3 · 组合工作流与配置** | [`src/planning/`](src/planning/)、[`src/conversation/`](src/conversation/)、[`src/config/`](src/config/) | 任务交接进度、任务图 DAG 与引擎、Provider 流分片、对话消息、轮次、纠偏、会话以及纯代理默认值。 |
| **P2 · 复合领域** | [`src/subagents/`](src/subagents/)、[`src/context/`](src/context/) | 子代理记录/角色配置/工具契约、上下文输入预算、Token 测量、步骤投影与归因用户消息包装。 |
| **P1 · 核心领域** | [`src/permissions/`](src/permissions/)、[`src/knowledge/`](src/knowledge/)、[`src/tools/`](src/tools/) | 沙箱与审批模式及授权、知识安全/技能/记忆契约、工具错误分类/展示/实时输出/编辑参数/MCP/Code Mode/轨迹。 |
| **P0 · 基础叶子** | [`src/primitives/`](src/primitives/)、[`src/reasoning/`](src/reasoning/) | JSON 类型、文本截断、Myers 行级差异、`IpcResult`、共享 ID 校验，以及推理思考力度选择与覆盖。 |

单包内部契约保留在各自归属包中，不再上提到 `@mico/protocol`（例如 [`@mico/coding-agent`](../coding-agent/src/ports/tool-capabilities.ts) 中的工具能力矩阵、[`verification-patterns.ts`](../coding-agent/src/governance/security/verification-patterns.ts) 中的验证命令模式，以及 [`taint-policy.ts`](../coding-agent/src/governance/information-flow/taint-policy.ts) 中的污点标志）。

## 查找契约

[`TurnStartRequest.source`](src/conversation/turn.ts) 指定输入来源。新消息可省略该字段。队列消息使用 `{ kind: 'queued', itemId }`，请求 ID 由 `queuedTurnRequestId(itemId)` 生成。重试使用新的请求 ID，并通过 `{ kind: 'retry', runId }` 指向最后一次失败或中断的执行。[校验器](src/conversation/turn.schema.ts)拒绝旧重试标志和不匹配的队列键。

| 改动 | 纯入口（`@mico/protocol`） | 运行时校验（`@mico/protocol/schemas`） |
| --- | --- | --- |
| 基础原语、`IpcResult`、文本与行级差异、共享 ID | [`primitives/`](src/primitives/)（`json.ts`、`text.ts`、`line-diff.ts`、`ipc-result.ts`） | [ID 校验](src/primitives/ids.schema.ts) |
| 推理等级、能力覆盖与思考力度解析 | [推理](src/reasoning/reasoning.ts) | [推理校验](src/reasoning/reasoning.schema.ts) |
| 沙箱和审批模式、授权与作用域决策 | [权限](src/permissions/permissions.ts) | [权限校验](src/permissions/permissions.schema.ts) |
| 知识安全规则、技能与记忆记录/输入 | [安全](src/knowledge/safety.ts)、[技能](src/knowledge/skills.ts)、[记忆](src/knowledge/memory.ts) | [技能校验](src/knowledge/skills.schema.ts)、[记忆校验](src/knowledge/memory.schema.ts) |
| 工具错误分类、展示、实时输出、编辑参数、MCP 与轨迹 | [工具](src/tools/)（`error-kind.ts`、`presentation.ts`、`output.ts`、`edit-arguments.ts`、`mcp.ts`、`trace.ts`） | [编辑参数](src/tools/edit-arguments.schema.ts)、[MCP](src/tools/mcp.schema.ts)、[轨迹](src/tools/trace.schema.ts)、[轮次流](src/conversation/turn.schema.ts) |
| `RunCode` 工具模式、执行轮次与嵌套工具调用 | [Code Mode](src/tools/code-mode.ts) | [Code Mode 校验](src/tools/code-mode.schema.ts) |
| 子代理记录、角色配置、任务分派、事件与工作树状态 | [记录](src/subagents/records.ts)、[角色配置](src/subagents/profiles.ts)、[工具契约](src/subagents/tools.ts) | [子代理校验](src/subagents/subagent.schema.ts) |
| 上下文预算、Token 测量、步骤投影与归因上下文 | [预算](src/context/budget.ts)、[测量](src/context/measurement.ts)、[投影](src/context/projection.ts)、[归因](src/context/attributed-context.ts) | [测量校验](src/context/measurement.schema.ts)、[投影校验](src/context/projection.schema.ts) |
| 任务交接进度与执行任务图 DAG | [任务进度](src/planning/task-progress.ts)、[任务图](src/planning/task-graph.ts)、[图引擎](src/planning/task-graph-engine.ts) | [任务进度校验](src/planning/task-progress.schema.ts)、[任务图校验](src/planning/task-graph.schema.ts) |
| Provider 流、对话消息、轮次、纠偏与会话摘要 | [Provider 流](src/conversation/provider-stream.ts)、[对话](src/conversation/chat.ts)、[轮次](src/conversation/turn.ts)、[会话](src/conversation/session.ts) | [对话校验](src/conversation/chat.schema.ts)、[轮次校验](src/conversation/turn.schema.ts)、[会话校验](src/conversation/session.schema.ts) |

保持[纯代理默认值](src/config/agent-defaults.ts)与[桌面设置解析器](../../src/shared/ipc/schemas/agent-settings.ts)一致。分别保留 `sandboxMode` 和 `approvalMode`。将两者映射到旧的 `permissionMode` 会丢失信息。

## 修改契约

1. 在 [`src/`](src/) 下对应领域的目录中定义共享纯类型、常量与无 Zod 辅助函数，并放置在维持无环 DAG 的最低层级（`P0`–`P3`）。包内直接导入同层或下层文件，禁止导入 [`src/index.ts`](src/index.ts) 或 [`src/schemas.ts`](src/schemas.ts)。
2. 若边界读取不受信的数据，在纯模块旁就近放置 `*.schema.ts` 文件，使用 `satisfies z.ZodType<T>` 在编译期保证类型一致，并在 [`src/schemas.ts`](src/schemas.ts) 中仅导出 Schema，纯类型和常量统一由 [`src/index.ts`](src/index.ts) 导出。参见[轮次类型](src/conversation/turn.ts)与[轮次校验](src/conversation/turn.schema.ts)。
3. 核对使用方。进程内会话直接调用 `CodingAgent`。桌面端使用 [IPC 清单](../../src/shared/IpcChannel.ts)中的具名通道，通过[桌面契约](../../src/shared/ipc/contracts.ts)校验各项操作，包括[子代理控制](../../src/shared/ipc/schemas/agents.ts)。详见[桌面调用路径](../../docs/architecture/desktop-host.zh-CN.md#类型化-ipc-边界与发送方清理)。
4. 使用 `pnpm --filter @mico/protocol typecheck` 和 `pnpm --filter @mico/protocol test` 检查[类型一致性与载荷校验](src/__tests__/protocol-boundary.schema.test.ts)。导入限制见[设计原则](../../docs/design.zh-CN.md)。

运行时代码独立于平台 API、Node 内置模块、React 和产品服务。**两个入口均禁止导入 `ai` 与 `@ai-sdk/*`**（包括仅类型导入）。根入口模块在生产代码中不允许任何外部依赖；只有就近放置的 `*.schema.ts` 文件与 [`src/schemas.ts`](src/schemas.ts) 可导入 `zod`。
