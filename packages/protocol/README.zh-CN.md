# @mico/protocol

[English](README.md)

桌面端、代理运行时和评测代码通过两个[公共入口](package.json)共享数据结构。根据调用方需求选择入口。

| 入口 | 内容 | 使用方 |
| --- | --- | --- |
| [`@mico/protocol`](src/index.ts) | TypeScript 类型、常量、[上下文预算](src/context-budget.ts)、[IPC 结果](src/ipc-result.ts)、[归属上下文](src/attributed-context.ts)、[文本截断](src/text-truncation.ts)、[工具能力矩阵](src/tool-capabilities.ts)、[行级差异](src/line-diff.ts)、知识安全与工具展示辅助函数 | 包括渲染端和预加载。根入口无运行时 Zod 依赖。 |
| [`@mico/protocol/schemas`](src/schemas/index.ts) | 根入口导出及 Zod 校验规则与解析器 | 主进程、共享契约、编码代理与评测边界 |

## 查找契约

[`TurnStartRequest.source`](src/types/turn.ts) 指定输入来源。新消息可省略该字段。队列消息使用 `{ kind: 'queued', itemId }`，请求 ID 由 `queuedTurnRequestId(itemId)` 生成。重试使用新的请求 ID，并通过 `{ kind: 'retry', runId }` 指向最后一次失败或中断的执行。[校验器](src/schemas/turn.ts)拒绝旧重试标志和不匹配的队列键。

| 改动 | 纯入口 | 运行时校验 |
| --- | --- | --- |
| 沙箱和审批模式、授权与作用域决策 | [权限](src/types/permissions.ts) | [权限校验](src/schemas/permissions.ts) |
| 子代理角色、任务分派、事件与工作树状态 | [子代理](src/types/subagent.ts) | [子代理校验](src/schemas/subagent.ts) |
| 工具实时输出与嵌套调用 | [工具输出](src/types/tool-output.ts) | [轮次校验](src/schemas/turn.ts) |
| `RunCode` 工具模式、执行轮次与嵌套工具调用 | [Code Mode](src/types/code-mode.ts) | [Code Mode 校验](src/schemas/code-mode.ts) |
| 记忆枚举、默认值、记录与工具/写入输入 | [记忆](src/types/memory.ts) | [记忆校验](src/schemas/memory.ts) |

保持[纯代理默认值](src/types/agent-defaults.ts)与[桌面设置解析器](../../src/shared/ipc/schemas/agent-settings.ts)一致。分别保留 `sandboxMode` 和 `approvalMode`。将两者映射到旧的 `permissionMode` 会丢失信息。

## 修改契约

1. 在 [`src/types/`](src/types/) 定义共享结构。纯入口和校验器共用的常量也放在这里。包内直接导入定义所在的文件。
2. 若边界读取不受信的数据，在 [`src/schemas/`](src/schemas/) 提供配套校验，并检查相关导出。参见[轮次类型](src/types/turn.ts)与[轮次校验](src/schemas/turn.ts)。
3. 核对使用方。进程内会话直接调用 `CodingAgent`。桌面端使用 [IPC 清单](../../src/shared/IpcChannel.ts)中的具名通道，通过[桌面契约](../../src/shared/ipc/contracts.ts)校验各项操作，包括[子代理控制](../../src/shared/ipc/schemas/agents.ts)。详见[桌面调用路径](../../docs/architecture/desktop-host.zh-CN.md#类型化-ipc-边界与发送方清理)。
4. 使用 `pnpm --filter @mico/protocol typecheck` 和 `pnpm --filter @mico/protocol test` 检查[类型一致性与载荷校验](src/schemas/protocol-boundary.test.ts)。导入限制见[设计原则](../../docs/design.zh-CN.md)。

运行时代码独立于平台 API 和产品服务。两个入口均允许从 `ai` 仅导入类型。只有校验入口可导入 Zod。
