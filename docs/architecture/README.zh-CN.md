# Mico 领域架构

[English](README.md) · [项目说明](../../README.zh-CN.md) · [设计与导入边界](../design.zh-CN.md) · [决策记录](../adr/README.zh-CN.md)

一条请求进入会话后，可能经历多个模型步骤和多次工具调用。定位问题时，先确定**谁有权做决定、决定改变了什么状态、在哪里能查到证据**。图中箭头表示请求、数据或结果的传递。代码允许的导入方向见[设计约束](../design.zh-CN.md)。

[![宿主接入、一次尝试中的决策及其依赖的资源](../diagrams/mico-domains.zh-CN.svg)](../diagrams/mico-domains.zh-CN.html)

[交互总图](../diagrams/mico-domains.zh-CN.html) · [图源](../diagrams/specs/mico-domains.zh-CN.json) · [领域术语](../../CONTEXT.zh-CN.md)

## 三层职责

1. **宿主接入与会话归属**。桌面端把请求绑定到窗口，无头宿主提供会话配置。两者共用回合执行器。评测通过无头入口创建受控会话。
2. **一次尝试中的决策**。会话负责准入。模型循环决定是否继续，上下文模块决定本步能看到什么，工具注册表和授权策略判断具体操作能否执行。
3. **资源与持久状态**。记忆服务提供范围内的事实，协议适配器与模型通信，工作区和 MCP 承担实际操作。桌面日志保存执行证据，供重放和恢复使用。

## 按问题查找

本地打开 HTML 后，选择组件可查看关联图或源码行。离线跳转需要把同语言的 HTML 放在同一目录。GitHub 源码链接指向图源记录的提交，需要联网。

| 领域指南 | 需要判断的问题 | 预览 · 交互 · 图源 |
| --- | --- | --- |
| [桌面接入](desktop-host.zh-CN.md) | 哪个窗口可以启动或停止回复？ | [SVG](../diagrams/mico-architecture.zh-CN.svg) · [HTML](../diagrams/mico-architecture.zh-CN.html) · [JSON](../diagrams/specs/mico-architecture.zh-CN.json) |
| [宿主装配](layered-harness.zh-CN.md) | 宿主需要提供哪些服务？ | [SVG](../diagrams/mico-coding-agent.zh-CN.svg) · [HTML](../diagrams/mico-coding-agent.zh-CN.html) · [JSON](../diagrams/specs/mico-coding-agent.zh-CN.json) |
| [回合生命周期](session-runtime.zh-CN.md) | 回复何时可见、提交或取消？ | [SVG](../diagrams/mico-runtime-workflow.zh-CN.svg) · [HTML](../diagrams/mico-runtime-workflow.zh-CN.html) · [JSON](../diagrams/specs/mico-runtime-workflow.zh-CN.json) |
| [上下文预算](context-and-memory.zh-CN.md) | 请求为什么在发送给模型前停止？ | [SVG](../diagrams/mico-context-assembly.zh-CN.svg) · [HTML](../diagrams/mico-context-assembly.zh-CN.html) · [JSON](../diagrams/specs/mico-context-assembly.zh-CN.json) |
| [会话历史](layered-harness.zh-CN.md) | 切换分支会恢复文件吗？ | [SVG](../diagrams/mico-history.zh-CN.svg) · [HTML](../diagrams/mico-history.zh-CN.html) · [JSON](../diagrams/specs/mico-history.zh-CN.json) |
| [模型路由](provider-protocols.zh-CN.md) | 谁按目标协议规整历史？ | [SVG](../diagrams/mico-ai-providers.zh-CN.svg) · [HTML](../diagrams/mico-ai-providers.zh-CN.html) · [JSON](../diagrams/specs/mico-ai-providers.zh-CN.json) |
| [流式工具参数](provider-protocols.zh-CN.md) | 流式参数何时才算完整？ | [SVG](../diagrams/mico-provider-stream.zh-CN.svg) · [HTML](../diagrams/mico-provider-stream.zh-CN.html) · [JSON](../diagrams/specs/mico-provider-stream.zh-CN.json) |
| [工具授权](tools-skills-mcp.zh-CN.md) | 哪些调用可以真正开始执行？ | [SVG](../diagrams/mico-tool-execution.zh-CN.svg) · [HTML](../diagrams/mico-tool-execution.zh-CN.html) · [JSON](../diagrams/specs/mico-tool-execution.zh-CN.json) |
| [RunCode 与子代理](tools-skills-mcp.zh-CN.md#runcode) | 子代理能否借用父代理的工具权限？ | [SVG](../diagrams/mico-nested.zh-CN.svg) · [HTML](../diagrams/mico-nested.zh-CN.html) · [JSON](../diagrams/specs/mico-nested.zh-CN.json) |
| [MCP 调用](tools-skills-mcp.zh-CN.md#mcp-目录与调用前重验) | 为什么已批准的操作仍会被阻止？ | [SVG](../diagrams/mico-mcp.zh-CN.svg) · [HTML](../diagrams/mico-mcp.zh-CN.html) · [JSON](../diagrams/specs/mico-mcp.zh-CN.json) |
| [数据归属](storage-and-durability.zh-CN.md) | 一条记录属于哪个桌面数据库？ | [SVG](../diagrams/mico-system-context.zh-CN.svg) · [HTML](../diagrams/mico-system-context.zh-CN.html) · [JSON](../diagrams/specs/mico-system-context.zh-CN.json) |
| [恢复判定](storage-and-durability.zh-CN.md) | 中断后什么情况会阻止重试？ | [SVG](../diagrams/mico-durability-recovery.zh-CN.svg) · [HTML](../diagrams/mico-durability-recovery.zh-CN.html) · [JSON](../diagrams/specs/mico-durability-recovery.zh-CN.json) |
| [评测](evaluation-and-verification.zh-CN.md) | 评分器如何验证文件变化？ | [SVG](../diagrams/mico-evaluation.zh-CN.svg) · [HTML](../diagrams/mico-evaluation.zh-CN.html) · [JSON](../diagrams/specs/mico-evaluation.zh-CN.json) |

## 追踪一次文件写入

模型输出了写文件的参数，界面也显示了工具卡片。要判断文件是否改变，沿三条记录检查。

1. **提议**。流式参数可能被截断。仅凭界面预览无法证明调用已执行。
2. **执行**。注册表复核目标和权限。被拒绝的调用可以产生错误结果，却没有开始记录。获准的操作先记录开始，再接触工作区。
3. **恢复**。操作可能已经改变文件，进程却在写入结果前退出。此时先检查实际文件并核实未决调用，再判断能否重试。恢复模型历史与恢复文件是两件事。

## 实现入口

[桌面 AI 宿主](../../src/main/ai/README.zh-CN.md)负责接入各领域服务。通过[源码索引](layered-harness.zh-CN.md#按行为定位源码)可按具体行为找到对应的实现。

| 职责 | 工作区包 |
| --- | --- |
| 共享类型、模型协议与循环 | [@mico/protocol](../../packages/protocol/README.zh-CN.md) · [@mico/ai-providers](../../packages/ai-providers/README.zh-CN.md) · [@mico/agent-core](../../packages/agent-core/README.zh-CN.md) |
| QuickJS-WASM 代码模式沙箱底座 | [@mico/code-mode](../../packages/code-mode/README.zh-CN.md) |
| 统一编程代理（工具、治理、上下文、知识、子代理与运行时） | [@mico/coding-agent](../../packages/coding-agent/README.zh-CN.md) |
| 评测与共享 UI | [@mico/eval](../../packages/eval/README.zh-CN.md) · [@mico/ui](../../packages/ui/README.zh-CN.md) |
