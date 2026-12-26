# Mico 架构总览

[English](README.md) · [项目说明](../../README.zh-CN.md) · [设计与导入边界](../design.zh-CN.md) · [决策记录](../adr/README.zh-CN.md)

## 架构分层地图

从[系统边界图](../diagrams/mico-system-context.zh-CN.html)看外部参与者，从[桌面总览](../diagrams/mico-architecture.zh-CN.svg)看进程。React 通过 `@renderer/api` 使用隔离桥接层。主进程校验 IPC、管理存储和审批。桌面与无界面入口共用 `CodingAgent`，通过不同的存储和权限策略适配宿主。

## 权威文档速查

按问题选择一份指南。HTML 在本地可交互，SVG 适合仓库预览。

| 问题 | 涵盖范围 | 查看流程 |
| --- | --- | --- |
| [如何按行为定位代码？](layered-harness.zh-CN.md) | 会话 API、桌面组合与测试夹具 | [HTML](../diagrams/mico-coding-agent.zh-CN.html) · [SVG](../diagrams/mico-coding-agent.zh-CN.svg) |
| [一次回合如何运行？](session-runtime.zh-CN.md) | 更正、排队、工具审批、重试与运行检查 | [HTML](../diagrams/mico-runtime-workflow.zh-CN.html) · [SVG](../diagrams/mico-runtime-workflow.zh-CN.svg) |
| [在哪里校验 IPC？](desktop-host.zh-CN.md) | 生命周期、模型设置、渲染端状态、聊天传输与事件投递 | [HTML](../diagrams/mico-architecture.zh-CN.html) · [SVG](../diagrams/mico-architecture.zh-CN.svg) |
| [这个回合能否重试？](storage-and-durability.zh-CN.md) | WAL、租约、CAS 句柄、检查点与中断的工具 | [HTML](../diagrams/mico-durability-recovery.zh-CN.html) · [SVG](../diagrams/mico-durability-recovery.zh-CN.svg) |
| [下个模型步骤会看到什么？](context-and-memory.zh-CN.md) | 预算、检索、观察恢复、折叠、压缩与记忆 | [HTML](../diagrams/mico-context-assembly.zh-CN.html) · [SVG](../diagrams/mico-context-assembly.zh-CN.svg) |
| [哪些操作可以执行？](tools-skills-mcp.zh-CN.md) | 工作区策略、工作者、技能信任、沙箱与 MCP 复验 | [HTML](../diagrams/mico-tool-execution.zh-CN.html) · [SVG](../diagrams/mico-tool-execution.zh-CN.svg) |
| [模型协议如何统一？](provider-protocols.zh-CN.md) | 发现、协商、SSE、NDJSON、工具参数与重放 | [HTML](../diagrams/mico-ai-providers.zh-CN.html) · [SVG](../diagrams/mico-ai-providers.zh-CN.svg) |
| [如何验证行为？](evaluation-and-verification.zh-CN.md) | 形式化模型、离线检查、收费探针与配对试验 | [CI](../ci.zh-CN.md) · [测试](../testing.zh-CN.md) |

## 架构决策记录

[九条决策记录](../adr/README.zh-CN.md)说明 IPC、日志、执行分层、协议、上下文、授权、存储、检索与形式化验证的取舍。改动边界时核对[导入检查](../../scripts/lint/architecture.mjs)。

## 交互式图表与工作区包指南

- [五视图浏览器](../diagrams/harness-explorer.html)支持中英文与路径追踪。另见[九张 Archify 图索引](layered-harness.zh-CN.md#架构视图评估)、[流式参数解析](../diagrams/mico-provider-stream.zh-CN.html)和[重建说明](../diagrams/archify/optimization-prompts.zh-CN.md)。
- [主进程 AI 入口](../../src/main/ai/README.zh-CN.md)连接桌面服务与工作区包。六个包各有独立指南。

[@mico/protocol](../../packages/protocol/README.zh-CN.md) · [@mico/ai-providers](../../packages/ai-providers/README.zh-CN.md) · [@mico/agent-core](../../packages/agent-core/README.zh-CN.md) · [@mico/coding-agent](../../packages/coding-agent/README.zh-CN.md) · [@mico/eval](../../packages/eval/README.zh-CN.md) · [@mico/ui](../../packages/ui/README.zh-CN.md)
